"""Git: status, diff, stage, commit, branches, histórico em grafo, merge e conflitos."""
import asyncio
import os

from aiohttp import web


async def run(root, *args, input: str | None = None, timeout=120):
    env = os.environ.copy()
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["LC_ALL"] = "C.UTF-8"
    env.setdefault("GIT_EDITOR", "true")
    proc = await asyncio.create_subprocess_exec(
        "git", *args, cwd=root, env=env,
        stdin=asyncio.subprocess.PIPE if input is not None else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await asyncio.wait_for(proc.communicate(input.encode() if input is not None else None), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        return 124, "", "tempo esgotado"
    return proc.returncode, out.decode("utf-8", "replace"), err.decode("utf-8", "replace")


async def toplevel(path):
    code, out, _ = await run(path, "rev-parse", "--show-toplevel")
    return out.strip() if code == 0 else None


def parse_status(out: str):
    branch = {"head": None, "upstream": None, "ahead": 0, "behind": 0, "oid": None}
    files = []
    parts = out.split("\0")
    i = 0
    while i < len(parts):
        line = parts[i]
        i += 1
        if not line:
            continue
        if line.startswith("# "):
            k, _, v = line[2:].partition(" ")
            if k == "branch.head":
                branch["head"] = v
            elif k == "branch.upstream":
                branch["upstream"] = v
            elif k == "branch.oid":
                branch["oid"] = v
            elif k == "branch.ab":
                a, b = v.split()
                branch["ahead"], branch["behind"] = int(a), -int(b)
            continue
        t = line[0]
        if t == "1":
            f = line.split(" ", 8)
            xy, path = f[1], f[8]
            files.append({"path": path, "x": xy[0], "y": xy[1]})
        elif t == "2":
            f = line.split(" ", 9)
            xy, path = f[1], f[9]
            orig = parts[i]
            i += 1
            files.append({"path": path, "x": xy[0], "y": xy[1], "orig": orig})
        elif t == "u":
            f = line.split(" ", 10)
            files.append({"path": f[10], "x": "U", "y": "U", "conflict": True, "xy": f[1]})
        elif t == "?":
            files.append({"path": line[2:], "x": "?", "y": "?", "untracked": True})
    return branch, files


async def status(request):
    root = await toplevel(request.query["path"])
    if not root:
        return web.json_response({"repo": False})
    code, out, err = await run(root, "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all")
    if code != 0:
        return web.json_response({"repo": True, "root": root, "error": err})
    branch, files = parse_status(out)
    gitdir = (await run(root, "rev-parse", "--git-dir"))[1].strip()
    gd = os.path.join(root, gitdir) if not os.path.isabs(gitdir) else gitdir
    state = None
    if os.path.exists(os.path.join(gd, "MERGE_HEAD")):
        state = "merge"
    elif os.path.exists(os.path.join(gd, "rebase-merge")) or os.path.exists(os.path.join(gd, "rebase-apply")):
        state = "rebase"
    elif os.path.exists(os.path.join(gd, "CHERRY_PICK_HEAD")):
        state = "cherry-pick"
    elif os.path.exists(os.path.join(gd, "REVERT_HEAD")):
        state = "revert"
    msg = ""
    if state == "merge":
        try:
            msg = open(os.path.join(gd, "MERGE_MSG"), encoding="utf-8").read()
        except Exception:
            pass
    return web.json_response({"repo": True, "root": root, "branch": branch, "files": files, "state": state, "mergeMsg": msg})


async def show(request):
    """Conteúdo de um arquivo numa revisão: ref = HEAD | :0 (index) | :1 :2 :3 (estágios de conflito) | <hash>"""
    root = request.query["root"]
    ref = request.query.get("ref", "HEAD")
    path = request.query["file"]
    rel = os.path.relpath(path, root) if os.path.isabs(path) else path
    spec = f"{ref}:{rel}" if not ref.startswith(":") else f"{ref}:{rel}"
    code, out, err = await run(root, "show", spec)
    return web.json_response({"text": out if code == 0 else "", "exists": code == 0})


async def action(request):
    d = await request.json()
    root = d["root"]
    a = d["action"]
    paths = d.get("paths", [])
    args = None
    if a == "stage":
        args = ["add", "-A", "--", *paths]
    elif a == "stageAll":
        args = ["add", "-A"]
    elif a == "unstage":
        args = ["restore", "--staged", "--", *paths]
    elif a == "unstageAll":
        args = ["reset", "-q"]
    elif a == "discard":
        tracked = [p for p in paths if p not in d.get("untracked", [])]
        out = []
        if tracked:
            out.append(await run(root, "restore", "--worktree", "--source=HEAD", "--staged", "--", *tracked))
        for p in d.get("untracked", []):
            out.append(await run(root, "clean", "-f", "--", p))
        bad = [o for o in out if o[0] != 0]
        return web.json_response({"ok": not bad, "error": bad[0][2] if bad else ""})
    elif a == "commit":
        args = ["commit", "-F", "-"]
        if d.get("amend"):
            args.append("--amend")
        if d.get("all"):
            args.append("-a")
        code, out, err = await run(root, *args, input=d.get("message", ""))
        return web.json_response({"ok": code == 0, "out": out, "error": err if code else ""})
    elif a == "push":
        code, out, err = await run(root, "push", timeout=300)
        if code != 0 and "no upstream" in err:
            br = (await run(root, "rev-parse", "--abbrev-ref", "HEAD"))[1].strip()
            code, out, err = await run(root, "push", "-u", "origin", br, timeout=300)
        return web.json_response({"ok": code == 0, "out": out + err, "error": err if code else ""})
    elif a == "pull":
        args = ["pull", "--no-edit"] + (["--rebase"] if d.get("rebase") else [])
    elif a == "fetch":
        args = ["fetch", "--all", "--prune"]
    elif a == "checkout":
        args = ["checkout", d["branch"]]
    elif a == "createBranch":
        args = ["checkout", "-b", d["branch"]] + ([d["from"]] if d.get("from") else [])
    elif a == "deleteBranch":
        args = ["branch", "-D" if d.get("force") else "-d", d["branch"]]
    elif a == "merge":
        args = ["merge", "--no-edit", d["branch"]]
    elif a == "mergeAbort":
        args = ["merge", "--abort"]
    elif a == "mergeContinue":
        args = ["commit", "--no-edit"]
    elif a == "rebaseAbort":
        args = ["rebase", "--abort"]
    elif a == "rebaseContinue":
        args = ["-c", "core.editor=true", "rebase", "--continue"]
    elif a == "stash":
        args = ["stash", "push", "-u", "-m", d.get("message") or "WB stash"]
    elif a == "stashPop":
        args = ["stash", "pop"]
    elif a == "init":
        args = ["init"]
    elif a == "resolve":
        # resolve com a versão inteira de um lado
        side = "--ours" if d["side"] == "ours" else "--theirs"
        c1 = await run(root, "checkout", side, "--", *paths)
        if c1[0] != 0:
            return web.json_response({"ok": False, "error": c1[2]})
        args = ["add", "--", *paths]
    elif a == "revertCommit":
        args = ["revert", "--no-edit", d["hash"]]
    elif a == "cherryPick":
        args = ["cherry-pick", d["hash"]]
    elif a == "resetTo":
        args = ["reset", "--" + d.get("mode", "mixed"), d["hash"]]
    elif a == "checkoutCommit":
        args = ["checkout", d["hash"]]
    if args is None:
        return web.json_response({"ok": False, "error": "ação desconhecida"})
    code, out, err = await run(root, *args, timeout=300)
    return web.json_response({"ok": code == 0, "out": out + err, "error": err if code else ""})


async def branches(request):
    root = request.query["root"]
    code, out, _ = await run(root, "for-each-ref", "--sort=-committerdate",
                             "--format=%(refname)%00%(refname:short)%00%(objectname:short)%00%(HEAD)%00%(upstream:short)%00%(committerdate:relative)%00%(subject)",
                             "refs/heads", "refs/remotes")
    items = []
    for line in out.splitlines():
        f = line.split("\0")
        if len(f) < 7 or f[1].endswith("/HEAD"):
            continue
        items.append({"ref": f[0], "name": f[1], "hash": f[2], "current": f[3] == "*", "upstream": f[4],
                      "date": f[5], "subject": f[6], "remote": f[0].startswith("refs/remotes/")})
    code, out, _ = await run(root, "stash", "list", "--format=%gd%00%s")
    stashes = [dict(zip(("ref", "subject"), l.split("\0"))) for l in out.splitlines()]
    return web.json_response({"branches": items, "stashes": stashes})


async def log(request):
    root = request.query["root"]
    n = request.query.get("n", "400")
    args = ["log", "--date-order", f"-n{n}", "--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%D%x00%s"]
    if request.query.get("all", "1") == "1":
        args.append("--all")
    if request.query.get("file"):
        args += ["--follow", "--", request.query["file"]]
    code, out, err = await run(root, *args)
    commits = []
    for line in out.splitlines():
        f = line.split("\0")
        if len(f) < 7:
            continue
        commits.append({"hash": f[0], "parents": f[1].split() if f[1] else [], "author": f[2], "email": f[3],
                        "time": int(f[4]), "refs": [r.strip() for r in f[5].split(",") if r.strip()], "subject": f[6]})
    return web.json_response({"commits": commits, "error": err if code else ""})


async def commit_info(request):
    root, h = request.query["root"], request.query["hash"]
    code, out, _ = await run(root, "show", "--no-color", "--format=%H%n%P%n%an <%ae>%n%ad%n%B%x00", "--name-status", h)
    head, _, files = out.partition("\0")
    lines = head.split("\n")
    changes = []
    for l in files.strip().splitlines():
        p = l.split("\t")
        if len(p) >= 2:
            changes.append({"status": p[0][0], "path": p[-1], "orig": p[1] if len(p) > 2 else None})
    return web.json_response({"hash": lines[0], "parents": lines[1].split(), "author": lines[2], "date": lines[3],
                              "message": "\n".join(lines[4:]).strip(), "files": changes})


async def diff_text(request):
    """Diff unificado (staged ou não) — usado para gerar mensagem de commit com IA."""
    root = request.query["root"]
    staged = request.query.get("staged") == "1"
    args = ["diff", "--no-color", "--stat", "-p"] + (["--cached"] if staged else [])
    code, out, _ = await run(root, *args)
    return web.json_response({"diff": out[:200000]})


async def blame(request):
    root, path = request.query["root"], request.query["file"]
    code, out, _ = await run(root, "blame", "--line-porcelain", "--", path)
    lines, cur = [], {}
    for l in out.splitlines():
        if l.startswith("\t"):
            lines.append({"hash": cur.get("hash", "")[:8], "author": cur.get("author", ""), "time": int(cur.get("author-time", 0) or 0),
                          "summary": cur.get("summary", "")})
            cur = {}
        elif not cur.get("hash"):
            cur["hash"] = l.split(" ")[0]
        else:
            k, _, v = l.partition(" ")
            cur[k] = v
    return web.json_response({"lines": lines})
