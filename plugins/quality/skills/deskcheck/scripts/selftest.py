#!/usr/bin/env python3
"""End-to-end smoke test: throwaway repo -> render -> serve -> toggle -> persist."""
import json
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server as srv
from render_diff import render_file


def sh(cwd, *cmd):
    subprocess.run(cmd, cwd=cwd, check=True, capture_output=True)


def main():
    tmp = Path(tempfile.mkdtemp(prefix='deskcheck-selftest-'))
    repo, ws = tmp / 'repo', tmp / 'ws'
    repo.mkdir(), ws.mkdir()
    sh(repo, 'git', 'init', '-q', '-b', 'main')
    sh(repo, 'git', 'config', 'user.email', 't@t')
    sh(repo, 'git', 'config', 'user.name', 't')
    (repo / 'app.py').write_text('def add(a, b):\n    return a + b\n')
    sh(repo, 'git', 'add', '.')
    sh(repo, 'git', 'commit', '-qm', 'init')
    sh(repo, 'git', 'checkout', '-qb', 'feature')
    (repo / 'app.py').write_text(
        'def add(a, b):\n    return a + b  # sum\n\n\ndef sub(a, b):\n    return a - b\n')
    sh(repo, 'git', 'add', '.')
    sh(repo, 'git', 'commit', '-qm', 'add sub')

    hunks = render_file(str(repo), 'main', 'app.py')
    assert hunks and '<table class="diff">' in hunks[0]['html'], hunks
    assert 'class="emph"' in hunks[0]['html'], 'intra-line emphasis missing'
    assert len(hunks[0]['id']) == 12, hunks[0]
    hunk_key = f"hunk:app.py:{hunks[0]['id']}"

    (ws / 'sections.json').write_text(json.dumps({
        'title': 'selftest', 'branch': 'feature',
        'sections': [{'id': 'core', 'title': 'Core change', 'difficulty': 3,
                      'summary': 'adds sub()', 'files': ['app.py']}],
    }))

    import argparse
    srv.Handler.args = argparse.Namespace(
        workspace=str(ws), repo=str(repo), target='main')
    srv.Handler.con = srv.open_db(ws)
    srv.Handler.base = srv.merge_base(str(repo), 'main')
    httpd = srv.ThreadingHTTPServer(('127.0.0.1', 0), srv.Handler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    page = urllib.request.urlopen(f'http://127.0.0.1:{port}/').read().decode()
    assert 'Core change' in page and '__DATA__' not in page
    assert '<table class="diff">' not in page, 'page should not inline diff HTML'
    assert '"diagrams": {}' in page, 'no diagram drawn -> no diagram block'

    # a section diagram is just <workspace>/diagrams/<id>.svg, re-read per page
    # load — so one drawn mid-review shows up on the next refresh, no restart
    (ws / 'diagrams').mkdir()
    (ws / 'diagrams' / 'core.svg').write_text(
        '<svg viewBox="0 0 10 10"><title>DIAGRAM_MARKER</title></svg>')
    (ws / 'diagrams' / 'broken.svg').write_bytes(b'\xff\xfe not utf-8')
    page2 = urllib.request.urlopen(f'http://127.0.0.1:{port}/').read().decode()
    assert 'DIAGRAM_MARKER' in page2, 'section diagram not inlined into the page'
    assert 'UnicodeDecodeError' not in page2, 'one bad svg must not 500 the review'

    # static assets are served from assets/, not inlined into the page
    assert '@font-face' not in page, 'fonts should be served, not inlined'
    fonts = urllib.request.urlopen(f'http://127.0.0.1:{port}/assets/fonts.css').read()
    assert b'@font-face' in fonts, 'fonts.css not served'
    for bad in ('/assets/../server.py', '/assets/nope.css', '/assets/x.py'):
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{port}{bad}')
            assert False, f'{bad} should 404'
        except urllib.error.HTTPError as e:
            assert e.code == 404, (bad, e.code)

    fd = json.loads(urllib.request.urlopen(
        f'http://127.0.0.1:{port}/api/filediff?path=app.py').read())
    assert fd['hunks'] and '<table class="diff">' in fd['hunks'][0]['html'], fd
    assert fd['hunks'][0]['id'] == hunks[0]['id'], fd
    cached = sqlite3.connect(ws / 'review.db').execute(
        'SELECT count(*) FROM render_cache').fetchone()
    assert cached[0] >= 1, 'render cache not populated'

    req = urllib.request.Request(
        f'http://127.0.0.1:{port}/api/toggle',
        data=json.dumps({'key': hunk_key}).encode(),
        headers={'Content-Type': 'application/json'})
    res = json.loads(urllib.request.urlopen(req).read())
    assert res == {'key': hunk_key, 'reviewed': True}, res

    state = json.loads(
        urllib.request.urlopen(f'http://127.0.0.1:{port}/api/state').read())
    assert state[hunk_key] is True, state

    prog = json.loads(
        urllib.request.urlopen(f'http://127.0.0.1:{port}/api/progress').read())
    assert prog == {'reviewed': 1, 'total': len(hunks)}, prog

    row = sqlite3.connect(ws / 'review.db').execute(
        'SELECT reviewed FROM reviews WHERE item_key=?', (hunk_key,)).fetchone()
    assert row == (1,), row

    # files changed after sectioning surface as an "Unsectioned changes" section
    assert 'Unsectioned changes' not in page
    (repo / 'extra.py').write_text('x = 1\n')
    sh(repo, 'git', 'add', 'extra.py')
    page2 = urllib.request.urlopen(f'http://127.0.0.1:{port}/').read().decode()
    assert 'Unsectioned changes' in page2 and 'extra.py' in page2
    assert srv.unsectioned_now(srv.Handler.args) == ['extra.py']

    # drift announce-once: fires only when stable across two polls, never twice
    # for the same set, and re-arms after the set clears (all folded in)
    d = ['extra.py']
    assert not srv._should_announce(d, None, None), 'first sighting: not stable'
    assert srv._should_announce(d, d, None), 'stable + new: announce'
    assert not srv._should_announce(d, d, d), 'already announced: stay quiet'
    assert srv._should_announce(d, d, ['other.py']), 'different set: announce'
    assert not srv._should_announce([], [], None), 'empty set: nothing to announce'

    # comments.json (from fetch_comments.py) is embedded into the page
    (ws / 'comments.json').write_text(json.dumps({
        'pr': 1, 'title': 't', 'url': 'u',
        'conversation': [{'author': 'alice', 'created_at': '2026-01-01T00:00:00Z',
                          'body': 'looks good overall', 'url': 'u'}],
        'inline': [{'path': 'app.py', 'line': 2, 'side': 'RIGHT', 'author': 'bob',
                    'created_at': '2026-01-01T00:00:00Z', 'body': 'nit here',
                    'url': 'u'}],
    }))
    page3 = urllib.request.urlopen(f'http://127.0.0.1:{port}/').read().decode()
    assert 'looks good overall' in page3 and 'nit here' in page3

    # legacy positional keys migrate to content-hash form
    con = srv.open_db(ws)
    con.execute("INSERT INTO reviews(item_key, reviewed) VALUES('hunk:app.py:0', 1)")
    con.execute("INSERT INTO reviews(item_key, reviewed) VALUES('file:app.py', 1)")
    con.commit()
    srv.migrate_legacy_keys(con, str(repo), 'main', srv.merge_base(str(repo), 'main'))
    migrated = {k for (k,) in con.execute('SELECT item_key FROM reviews')}
    assert hunk_key in migrated and f"file:app.py:{srv.file_hash(hunks)}" in migrated, migrated
    assert 'hunk:app.py:0' not in migrated and 'file:app.py' not in migrated, migrated

    # review-delta: mark a file (snapshot), change it, expect only the delta
    file_key = f'file:app.py:{srv.file_hash(hunks)}'

    def toggle_key(k):
        req = urllib.request.Request(
            f'http://127.0.0.1:{port}/api/toggle',
            data=json.dumps({'key': k}).encode(),
            headers={'Content-Type': 'application/json'})
        return json.loads(urllib.request.urlopen(req).read())

    if not toggle_key(file_key)['reviewed']:
        toggle_key(file_key)
    snap = sqlite3.connect(ws / 'review.db').execute(
        'SELECT content FROM snapshots WHERE path=?', ('app.py',)).fetchone()
    assert snap and 'def sub(a, b):' in snap[0], 'snapshot not captured'

    with open(repo / 'app.py', 'a') as f:
        f.write('\n\ndef mul(a, b):\n    return a * b\n')
    delta = json.loads(urllib.request.urlopen(
        f'http://127.0.0.1:{port}/api/reviewdelta?path=app.py').read())
    assert delta['available'] and len(delta['hunks']) == 1, delta
    assert 'mul' in delta['hunks'][0]['html'], 'delta missing new function'
    assert 'def add' not in delta['hunks'][0]['html'], \
        'delta should not re-show already-reviewed lines'
    unmarked = json.loads(urllib.request.urlopen(
        f'http://127.0.0.1:{port}/api/reviewdelta?path=nope.py').read())
    assert unmarked == {'available': False, 'hunks': []}, unmarked

    # backfill: a pre-snapshot-era mark is reconstructed from git history
    sh(repo, 'git', 'commit', '-aqm', 'add mul')
    hunks2 = render_file(str(repo), 'main', 'app.py')
    file_key2 = f'file:app.py:{srv.file_hash(hunks2)}'
    if not toggle_key(file_key2)['reviewed']:
        toggle_key(file_key2)
    con2 = srv.open_db(ws)
    con2.execute('DELETE FROM snapshots')
    con2.commit()
    with open(repo / 'app.py', 'a') as f:
        f.write('\n\ndef div(a, b):\n    return a / b\n')
    delta2 = json.loads(urllib.request.urlopen(
        f'http://127.0.0.1:{port}/api/reviewdelta?path=app.py').read())
    assert delta2['available'], 'backfill from history failed'
    assert 'div' in delta2['hunks'][0]['html'], delta2
    assert 'def add' not in delta2['hunks'][0]['html'], \
        'backfilled delta re-shows content reviewed at mark time'
    resnap = con2.execute('SELECT count(*) FROM snapshots').fetchone()
    assert resnap[0] == 1, 'backfill should persist the reconstructed snapshot'

    # stale mark: the working tree moves between page load and the click, so the
    # key still carries the hash the page was showing. Snapshotting what is on
    # disk now would store content the reviewer never saw, and review_delta
    # would diff it against itself and report "no content changes" while hiding
    # the edit. The mark still lands; only the snapshot is withheld.
    sh(repo, 'git', 'commit', '-aqm', 'add div')
    hunks3 = render_file(str(repo), 'main', 'app.py')
    stale_key = f'file:app.py:{srv.file_hash(hunks3)}'
    if not toggle_key(stale_key)['reviewed']:
        toggle_key(stale_key)
    (repo / 'app.py').write_text(
        (repo / 'app.py').read_text().replace('    return a * b\n', '    return b * a\n'))
    assert srv.file_hash(render_file(str(repo), 'main', 'app.py')) != \
        stale_key.rsplit(':', 1)[1], 'the edit should have changed the file hash'

    con2.execute('DELETE FROM snapshots')
    con2.commit()
    toggle_key(stale_key)          # un-review
    assert toggle_key(stale_key)['reviewed'], 're-review should still register'
    assert con2.execute('SELECT count(*) FROM snapshots').fetchone()[0] == 0, \
        'a mark carrying a stale hash must not snapshot content never reviewed'

    delta3 = json.loads(urllib.request.urlopen(
        f'http://127.0.0.1:{port}/api/reviewdelta?path=app.py').read())
    assert delta3['available'] and delta3['hunks'], \
        f'the edit made after page load must surface, not read as unchanged: {delta3}'
    html3 = delta3['hunks'][0]['html']
    assert 'class="del"' in html3 and 'class="add"' in html3, \
        f'the delta should show the edited line as a change: {html3}'

    # uncommitted-state badge: app.py currently has unstaged edits, then staged
    page4 = urllib.request.urlopen(f'http://127.0.0.1:{port}/').read().decode()
    assert '"wip": "edited"' in page4, 'unstaged edit not flagged'
    sh(repo, 'git', 'add', 'app.py')
    page5 = urllib.request.urlopen(f'http://127.0.0.1:{port}/').read().decode()
    assert '"wip": "staged"' in page5, 'staged change not flagged'

    # binary files decline to render a diff
    (repo / 'blob.bin').write_bytes(bytes(range(256)) * 16)
    sh(repo, 'git', 'add', 'blob.bin')
    sdata = json.loads((ws / 'sections.json').read_text())
    sdata['sections'][0]['files'].append('blob.bin')
    (ws / 'sections.json').write_text(json.dumps(sdata))
    fdb = json.loads(urllib.request.urlopen(
        f'http://127.0.0.1:{port}/api/filediff?path=blob.bin').read())
    assert 'no diff to display' in fdb['hunks'][0]['html'], fdb
    page6 = urllib.request.urlopen(f'http://127.0.0.1:{port}/').read().decode()
    assert '"binary": true' in page6, 'binary flag missing from page metadata'

    # sections.py CLI round-trip
    cli = Path(__file__).resolve().parent / 'sections.py'

    def cli_run(*cmd):
        return subprocess.run([sys.executable, str(cli), '--workspace', str(ws),
                               *cmd], capture_output=True, text=True)

    assert cli_run('add-section', 'extras', '--title', 'Extras',
                   '--difficulty', '1', '--summary', 's').returncode == 0
    assert cli_run('add-files', 'extras', 'extra.py').returncode == 0
    assert cli_run('add-hunk', 'extras', 'app.py', '0').returncode == 0
    data = json.loads((ws / 'sections.json').read_text())
    assert data['sections'][-1]['files'] == ['extra.py']
    assert data['sections'][-1]['extra_hunks'] == [{'file': 'app.py', 'index': 0}]
    assert 'extras' in cli_run('list').stdout
    assert cli_run('remove-files', 'extras', 'nope.py').returncode != 0
    assert cli_run('remove-section', 'extras').returncode == 0
    assert 'extras' not in cli_run('list').stdout

    # local notes: add via HTTP, read back, appear in the page, edit, delete
    def post(path, payload):
        req = urllib.request.Request(
            f'http://127.0.0.1:{port}{path}',
            data=json.dumps(payload).encode(),
            headers={'Content-Type': 'application/json'})
        return json.loads(urllib.request.urlopen(req).read())

    nr = post('/api/add-note', {'path': 'app.py', 'line': 2, 'side': 'RIGHT',
                                'body': 'racy note'})
    assert nr['ok'] and nr['note']['id'] == 1, nr
    nid = nr['note']['id']
    assert srv.read_notes(srv.Handler.con)[0]['body'] == 'racy note'
    assert 'racy note' in urllib.request.urlopen(f'http://127.0.0.1:{port}/').read().decode(), \
        'note not embedded in page DATA'
    try:
        post('/api/add-note', {'path': 'app.py', 'body': 'no line'})
        assert False, 'add-note without a line should 400'
    except urllib.error.HTTPError as e:
        assert e.code == 400, e.code
    assert post('/api/edit-note', {'id': nid, 'body': 'edited'})['note']['body'] == 'edited'
    assert post('/api/delete-note', {'id': nid})['ok']
    assert srv.read_notes(srv.Handler.con) == []
    # notes.py reads the same db for the agent
    import notes as notes_cli
    post('/api/add-note', {'path': 'app.py', 'line': 2, 'side': 'RIGHT', 'body': 'via cli'})
    md = notes_cli.as_markdown(notes_cli.read_notes(str(ws)))
    assert 'via cli' in md and 'app.py:2' in md, md

    # resolving a note (agent acted on it) hides it from the UI + future pulls,
    # but keeps it in the db as a record
    rid = notes_cli.read_notes(str(ws))[0]['id']
    assert notes_cli.resolve(str(ws), [rid]) == 1
    assert notes_cli.resolve(str(ws), [rid]) == 0, 'already-resolved re-resolved'
    assert notes_cli.read_notes(str(ws)) == [], 'resolved note still listed'
    assert len(notes_cli.read_notes(str(ws), include_resolved=True)) == 1
    assert srv.read_notes(srv.Handler.con) == [], 'resolved note still in page data'

    # resolved-thread parse: GraphQL reviewThreads -> {comment id: {resolved, thread_id}}
    import fetch_comments as fc
    idx = fc._index_from_threads([
        {'id': 'T1', 'isResolved': True,
         'comments': {'nodes': [{'databaseId': 10}, {'databaseId': 11}]}},
        {'id': 'T2', 'isResolved': False, 'comments': {'nodes': [{'databaseId': 20}]}},
    ])
    assert idx[10] == {'resolved': True, 'thread_id': 'T1'}, idx
    assert idx[11]['thread_id'] == 'T1' and idx[20] == {'resolved': False, 'thread_id': 'T2'}, idx

    # `:` dialog: one REVIEWER_MESSAGE line carrying JSON, so a multiline body
    # stays on one line; unknown context keys are dropped, empty body rejected
    import io
    from contextlib import redirect_stdout
    buf = io.StringIO()
    with redirect_stdout(buf):
        code, _ = srv.send_message({'body': 'why\nthis?', 'context': {
            'file': 'a.py', 'hunk': '@@ -1 +1 @@', 'bogus': 'x', 'section': 3}})
    out = buf.getvalue()
    assert code == 200 and out.count('\n') == 1 and out.startswith('REVIEWER_MESSAGE: '), out
    assert json.loads(out.split(': ', 1)[1]) == {
        'body': 'why\nthis?', 'context': {'file': 'a.py', 'hunk': '@@ -1 +1 @@'}}, out
    buf = io.StringIO()
    with redirect_stdout(buf):
        code, _ = srv.send_message({'body': '   '})
    assert code == 400 and buf.getvalue() == '', (code, buf.getvalue())

    # note signals: add/edit/delete each emit one PRIVATE_NOTE_* stdout line;
    # rejected/no-op calls stay silent
    import io
    from contextlib import redirect_stdout
    ndb = srv.open_db(tempfile.mkdtemp(prefix='deskcheck-notesig-'))

    def emit(fn, req):
        buf = io.StringIO()
        with redirect_stdout(buf):
            code, _ = fn(ndb, req)
        return code, buf.getvalue()

    code, out = emit(srv.add_note, {'path': 'a.py', 'line': 5, 'body': 'look'})
    assert code == 200 and 'PRIVATE_NOTE_ADDED: note #1 at a.py:5' in out, out
    code, out = emit(srv.edit_note, {'id': 1, 'body': 'changed'})
    assert code == 200 and 'PRIVATE_NOTE_EDITED: note #1 at a.py:5' in out, out
    code, out = emit(srv.delete_note, {'id': 1})
    assert code == 200 and 'PRIVATE_NOTE_DELETED: note #1 at a.py:5' in out, out
    code, out = emit(srv.add_note, {'path': 'a.py', 'body': 'no line'})
    assert code == 400 and out == '', (code, out)
    code, out = emit(srv.delete_note, {'id': 999})
    assert code == 200 and out == '', (code, out)

    # renames: the bulk page-build diff and the one-file /api/filediff diff
    # must give a renamed file the same hunk IDs, or its body never loads
    from render_diff import file_hunks, multi_file_hunks
    rrepo = tmp / 'rename'
    rrepo.mkdir()
    sh(rrepo, 'git', 'init', '-q', '-b', 'main')
    sh(rrepo, 'git', 'config', 'user.email', 't@t')
    sh(rrepo, 'git', 'config', 'user.name', 't')
    (rrepo / 'live_key.ex').write_text(''.join(f'line {i}\n' for i in range(40)))
    sh(rrepo, 'git', 'add', '.')
    sh(rrepo, 'git', 'commit', '-qm', 'init')
    sh(rrepo, 'git', 'checkout', '-qb', 'feature')
    sh(rrepo, 'git', 'mv', 'live_key.ex', 'collab_key.ex')
    (rrepo / 'collab_key.ex').write_text(
        ''.join(f'line {i}\n' for i in range(40)).replace('line 7', 'line seven'))
    sh(rrepo, 'git', 'commit', '-qam', 'rename')
    pair = ['live_key.ex', 'collab_key.ex']
    bulk = multi_file_hunks(str(rrepo), 'main', pair)
    for p in pair:
        one = file_hunks(str(rrepo), 'main', p)
        assert one, f'{p}: no hunks'
        assert [h['id'] for h in bulk[p]] == [h['id'] for h in one], (p, bulk[p], one)

    # a hunk that moves keeps its id (marks survive) but must not be served
    # cached HTML with its old line numbers (#5)
    srepo = tmp / 'shift'
    srepo.mkdir()
    sh(srepo, 'git', 'init', '-q', '-b', 'main')
    sh(srepo, 'git', 'config', 'user.email', 't@t')
    sh(srepo, 'git', 'config', 'user.name', 't')
    body = ''.join(f'line {i}\n' for i in range(40))
    (srepo / 'f.txt').write_text(body)
    sh(srepo, 'git', 'add', '.')
    sh(srepo, 'git', 'commit', '-qm', 'init')
    sh(srepo, 'git', 'checkout', '-qb', 'feature')
    (srepo / 'f.txt').write_text(body.replace('line 30\n', 'line thirty\n'))
    sargs = argparse.Namespace(workspace=str(tmp), repo=str(srepo), target='main')
    scon = srv.open_db(tempfile.mkdtemp(prefix='deskcheck-shift-'))
    sbase = srv.merge_base(str(srepo), 'main')
    before = srv.rendered_file(sargs, scon, sbase, 'f.txt')['hunks']
    (srepo / 'f.txt').write_text('new 1\nnew 2\n' + body.replace('line 30\n', 'line thirty\n'))
    after = srv.rendered_file(sargs, scon, sbase, 'f.txt')['hunks']
    moved = [h for h in after if h['id'] == before[0]['id']]
    assert len(after) == 2 and moved, (before, after)
    assert moved[0]['html'] == render_file(str(srepo), 'main', 'f.txt')[1]['html'], \
        'moved hunk served stale cached line numbers'

    httpd.shutdown()
    since_review_check(tmp)
    move_check(tmp)
    shutil.rmtree(tmp)
    print('PASS')


def since_review_check(tmp):
    """New since review: files that changed after their review finished,
    grouped by the commit that last changed them."""
    import argparse
    from render_diff import file_hunks
    repo, ws = tmp / 'since', tmp / 'since-ws'
    repo.mkdir(), ws.mkdir()
    sh(repo, 'git', 'init', '-q', '-b', 'main')
    sh(repo, 'git', 'config', 'user.email', 't@t')
    sh(repo, 'git', 'config', 'user.name', 't')
    lines = ''.join(f'line {i}\n' for i in range(30))
    for f in ('a.py', 'b.py', 'c.py'):
        (repo / f).write_text(lines)
    sh(repo, 'git', 'add', '.')
    sh(repo, 'git', 'commit', '-qm', 'init')
    sh(repo, 'git', 'checkout', '-qb', 'feature')

    def edit(f, old, new):
        (repo / f).write_text((repo / f).read_text().replace(old, new))

    def commit(msg):
        sh(repo, 'git', 'add', '-A')
        sh(repo, 'git', 'commit', '-qm', msg)
        return subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=repo, check=True,
                              capture_output=True, text=True).stdout.strip()

    for f in ('a.py', 'b.py', 'c.py'):
        edit(f, 'line 3\n', 'line three\n')
    commit('first round')
    (ws / 'sections.json').write_text(json.dumps({'title': 'since', 'sections': [
        {'id': 's', 'title': 'All', 'difficulty': 2,
         'files': ['a.py', 'b.py', 'c.py']}]}))
    srv.Handler.args = argparse.Namespace(workspace=str(ws), repo=str(repo), target='main')
    srv.Handler.con = srv.open_db(ws)
    srv.Handler.base = srv.merge_base(str(repo), 'main')
    httpd = srv.ThreadingHTTPServer(('127.0.0.1', 0), srv.Handler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    def get(path):
        return urllib.request.urlopen(f'http://127.0.0.1:{port}{path}').read().decode()

    def toggle(key):
        req = urllib.request.Request(
            f'http://127.0.0.1:{port}/api/toggle', data=json.dumps({'key': key}).encode(),
            headers={'Content-Type': 'application/json'})
        urllib.request.urlopen(req).read()

    def since():
        page = get('/')
        return json.loads(page.split('const DATA = ', 1)[1].split(';\n', 1)[0])['since']

    assert since() is None, 'nothing reviewed yet: no view'
    hunks = lambda f: file_hunks(str(repo), 'main', f)
    toggle(f'file:a.py:{srv.file_hash(hunks("a.py"))}')    # a: whole-file mark
    toggle(f'hunk:b.py:{hunks("b.py")[0]["id"]}')           # b: its only hunk
    # c is never reviewed
    s = since()
    assert s == {'commits': [], 'uncommitted': [], 'rewritten': [], 'other': []}, s

    edit('a.py', 'line 20\n', 'line twenty\n')
    tweak = commit('tweak a')
    edit('c.py', 'line 20\n', 'line twenty\n')
    (repo / 'd.py').write_text('new\n')
    more = commit('touch c, add d')
    edit('b.py', 'line 25\n', 'line 25 edited\n')          # uncommitted
    s = since()
    assert [c['sha'] for c in s['commits']] == [tweak, more], s
    assert s['commits'][0] == {'sha': tweak, 'subject': 'tweak a', 'files': ['a.py']}, s
    assert s['commits'][1]['files'] == ['c.py', 'd.py'], s
    assert s['uncommitted'] == ['b.py'], s

    # a commit's own diff: just that commit's change, read-only
    cd = json.loads(get(f'/api/commitdiff?sha={tweak}'))
    assert [f['path'] for f in cd['files']] == ['a.py'], cd
    assert 'twenty' in cd['files'][0]['hunks'][0]['html'], cd
    try:
        get('/api/commitdiff?sha=' + srv.Handler.base)
        assert False, 'the merge base is not a branch commit'
    except urllib.error.HTTPError as e:
        assert e.code == 404

    # finishing a file again moves its point: it leaves the view on reload
    toggle(f'file:a.py:{srv.file_hash(hunks("a.py"))}')
    s = since()
    assert s['commits'][0]['sha'] == more and 'a.py' not in str(s['commits']), s

    # a merge from the target is not a commit to review
    sh(repo, 'git', 'stash', '-q')
    sh(repo, 'git', 'checkout', '-q', 'main')
    (repo / 'e.py').write_text('upstream\n')
    commit('upstream change')
    sh(repo, 'git', 'checkout', '-q', 'feature')
    sh(repo, 'git', 'merge', '-q', '--no-edit', 'main')
    sh(repo, 'git', 'stash', 'pop', '-q')
    s = since()
    assert all('Merge' not in c['subject'] for c in s['commits']), s
    assert 'e.py' not in str(s), 'upstream file is not in the branch diff'

    # history rewritten under the review points: no commit to pin them to
    sh(repo, 'git', 'checkout', '-q', '.')
    sh(repo, 'git', 'reset', '-q', '--hard', 'main')
    edit('a.py', 'line 5\n', 'line five\n')
    edit('b.py', 'line 5\n', 'line five\n')
    commit('rewritten')
    s = since()
    assert s['rewritten'] == ['a.py', 'b.py'] and not s['commits'], s
    httpd.shutdown()



def move_check(tmp):
    """A file the branch added, reviewed, then moved keeps its marks at the new
    path, and an unrelated new file does not pick them up."""
    import argparse
    from render_diff import file_hunks
    repo, ws = tmp / 'move', tmp / 'move-ws'
    repo.mkdir(), ws.mkdir()
    sh(repo, 'git', 'init', '-q', '-b', 'main')
    sh(repo, 'git', 'config', 'user.email', 't@t')
    sh(repo, 'git', 'config', 'user.name', 't')
    (repo / 'README').write_text('base\n')
    sh(repo, 'git', 'add', '.')
    sh(repo, 'git', 'commit', '-qm', 'init')
    sh(repo, 'git', 'checkout', '-qb', 'feature')
    body = ''.join(f'line {i}\n' for i in range(40))
    (repo / 'a.py').write_text(body)
    (repo / 'b.py').write_text(body.replace('line 1\n', 'line one\n'))
    sh(repo, 'git', 'add', '.')
    sh(repo, 'git', 'commit', '-qm', 'add a and b')
    (ws / 'sections.json').write_text(json.dumps({'title': 'move', 'sections': [
        {'id': 's', 'title': 'All', 'difficulty': 2, 'files': ['a.py', 'b.py']}]}))
    args = argparse.Namespace(workspace=str(ws), repo=str(repo), target='main')
    con = srv.open_db(ws)
    srv.Handler.args, srv.Handler.con = args, con
    hunks = lambda f: file_hunks(str(repo), 'main', f)

    def mark(key):
        con.execute('INSERT OR REPLACE INTO reviews(item_key, reviewed) VALUES(?, 1)', (key,))
        con.commit()

    mark(f'file:a.py:{srv.file_hash(hunks("a.py"))}')   # a: whole-file mark
    mark(f'hunk:b.py:{hunks("b.py")[0]["id"]}')          # b: its hunk
    con.execute("INSERT INTO snapshots(path, content) VALUES('a.py', ?)", (body,))
    con.commit()
    assert srv.review_progress(args, con) == {'reviewed': 2, 'total': 2}

    sh(repo, 'git', 'mv', 'a.py', 'lib_a.py')
    sh(repo, 'git', 'mv', 'b.py', 'lib_b.py')
    (repo / 'c.py').write_text('unrelated\n')
    sh(repo, 'git', 'add', '.')
    sh(repo, 'git', 'commit', '-qm', 'move a and b, add c')
    # the agent re-sections the moved files
    (ws / 'sections.json').write_text(json.dumps({'title': 'move', 'sections': [
        {'id': 's', 'title': 'All', 'difficulty': 2,
         'files': ['lib_a.py', 'lib_b.py', 'c.py']}]}))
    assert srv.review_progress(args, con) == {'reviewed': 2, 'total': 3}
    state = srv.read_state(con)
    assert state.get(f'file:lib_a.py:{srv.file_hash(hunks("lib_a.py"))}'), state
    assert state.get(f'hunk:lib_b.py:{hunks("lib_b.py")[0]["id"]}'), state
    assert not any(k.startswith(('file:c.py:', 'hunk:c.py:')) for k in state), state
    snap = con.execute("SELECT content FROM snapshots WHERE path='lib_a.py'").fetchone()
    assert snap and snap[0] == body, 'snapshot follows the move'
    assert state.get(f'file:a.py:{srv.file_hash(hunks("lib_a.py"))}'), 'old rows stay'

    # an unmark at the new path sticks: marks are only copied to unmarked paths
    con.execute("UPDATE reviews SET reviewed=0 WHERE item_key LIKE 'hunk:lib_b.py:%'")
    con.commit()
    assert srv.review_progress(args, con) == {'reviewed': 1, 'total': 3}
    con.close()



if __name__ == '__main__':
    main()
