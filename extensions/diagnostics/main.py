"""CrossAgents API 1. Human-only controls and one agent.error observer."""
import json
import os
import sqlite3
import sys
import time
import uuid
from pathlib import Path

import evidence as ev
import tracker

DAY = 86400


def connect():
    db = sqlite3.connect(Path(os.environ["CROSSAGENTS_EXTENSION_DATA"]) / "diagnostics.db", timeout=5)
    db.row_factory = sqlite3.Row
    db.executescript("""
    CREATE TABLE IF NOT EXISTS seen(event TEXT PRIMARY KEY, at INTEGER);
    CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS watches(source TEXT PRIMARY KEY, reviewer TEXT, mode TEXT, last INTEGER, workspace TEXT);
    CREATE TABLE IF NOT EXISTS faults(
      id INTEGER PRIMARY KEY AUTOINCREMENT, signature TEXT UNIQUE, source TEXT, tag TEXT,
      first INTEGER, last INTEGER, count INTEGER, evidence TEXT,
      closed INTEGER DEFAULT 0, review TEXT, target TEXT, issue TEXT, armed TEXT, status TEXT,
      armed_until INTEGER DEFAULT 0, started INTEGER DEFAULT 0, review_at INTEGER DEFAULT 0);
    """)
    now = int(time.time())
    with db:
        # A terminated child might already have sent its request. Never replay it.
        db.execute("UPDATE faults SET status='uncertain' WHERE status='sending' AND started<?", (now-120,))
        db.execute("UPDATE faults SET status='offline' WHERE status='checking' AND started<?", (now-120,))
        db.execute("UPDATE faults SET review='unknown' WHERE review='sending' AND review_at<?", (now-120,))
        db.execute("UPDATE faults SET armed=NULL,status='expired' WHERE armed IS NOT NULL AND armed_until<=?", (now,))
        db.execute("DELETE FROM faults WHERE last<? AND armed IS NULL", (now-30*DAY,))
        db.execute("DELETE FROM seen WHERE at < ?", (now-30*DAY,))
    return db


def decode(row):
    if not row:
        raise ValueError()
    item = dict(row)
    for k in ("evidence","issue"):
        item[k] = json.loads(item[k]) if item[k] else None
    item["armed"] = bool(item["armed"])
    del item["signature"]
    return item


def get(db, i):
    return decode(db.execute("SELECT * FROM faults WHERE id=?", (i,)).fetchone())


def settings(db):
    return dict(db.execute("SELECT name,value FROM settings"))


def state(db):
    return {"ok":True, "metrics":settings(db).get("metrics") == "yes",
            "watch":[dict(r) for r in db.execute("SELECT source,reviewer,mode,last FROM watches")],
            "items":[decode(r) for r in db.execute("SELECT * FROM faults ORDER BY armed IS NOT NULL DESC,last DESC,id DESC LIMIT 100")]}


def workspace(agent):
    return ev.digest([ev.node_of(agent), agent.get("cwd")])


def agents():
    return ev.read("agents").get("agents", [])


def evidence(raw, agent, collect):
    e = ev.classify(raw)
    vendor = agent.get("plugin")
    node = next((n for n in ev.read("nodes").get("nodes",[]) if n["id"] == ev.node_of(agent)), {})
    e.update(hub=ev.version(ev.read("info").get("version")), machine=ev.machine(node),
             vendor=vendor if vendor in ev.VENDORS else "其他",
             cli=ev.plugin_info(node.get("plugins", []),vendor)["version"],
             metrics=ev.metrics(node) if collect else {})
    return e


def record(db, event):
    if event.get("type") != "agent.error":
        return
    source = event["data"]["id"]
    now = int(time.time())
    if db.execute("SELECT 1 FROM seen WHERE event=?", (event["id"],)).fetchone():
        return
    available = agents()
    agent = ev.find_agent(available, source)
    raw = event["data"]["message"]
    e = evidence(raw, agent, settings(db).get("metrics") == "yes")
    # Keep potentially sensitive strings in memory only. Require the same
    # session, working directory, versions and message for automated recurrence.
    signature = ev.digest([source, workspace(agent), e["hub"], e["vendor"], e["cli"], raw])
    tag = ev.digest([e["kind"], e["signal"], e["vendor"], e["hub"], e["machine"], e["cli"], ev.digest(raw)])[:16]
    review = post = None
    with db:
        if not db.execute("INSERT OR IGNORE INTO seen VALUES(?,?)", (event["id"],now)).rowcount:
            return
        db.execute("""INSERT INTO faults(signature,source,tag,first,last,count,evidence) VALUES(?,?,?,?,?,1,?)
                    ON CONFLICT(signature) DO UPDATE SET count=count+1,last=excluded.last,
                    evidence=excluded.evidence,closed=0""",
                   (signature, source, tag, now, now, json.dumps(e)))
        row = db.execute("SELECT * FROM faults WHERE signature=?", (signature,)).fetchone()
        i = row["id"]
        # An approved draft survives churn. Do not evict another case on a repeat.
        db.execute("""DELETE FROM faults WHERE id IN (
                    SELECT id FROM faults WHERE armed IS NULL AND id<>?
                    AND coalesce(status,'') NOT IN ('sending','checking','uncertain')
                    AND coalesce(review,'')!='sending'
                    ORDER BY last,id LIMIT max(0,(SELECT count(*) FROM faults)-100))""", (i,))
        if row["armed"]:
            if row["armed_until"] <= now:
                db.execute("UPDATE faults SET armed=NULL,status='expired' WHERE id=?", (i,))
            else:
                post = json.loads(row["armed"])
                db.execute("UPDATE faults SET armed=NULL,status='sending',started=? WHERE id=?", (now,i))
        watch = db.execute("SELECT * FROM watches WHERE source=?", (source,)).fetchone()
        if watch and now - watch["last"] >= 1800:
            peer = ev.find_agent(available, watch["reviewer"])
            if ev.eligible(agent, peer) and workspace(agent) == watch["workspace"]:
                review = watch["reviewer"]
                db.execute("UPDATE faults SET review='sending',target=?,review_at=? WHERE id=?", (review,now,i))
                if watch["mode"] == "once":
                    db.execute("DELETE FROM watches WHERE source=?", (source,))
                else:
                    db.execute("UPDATE watches SET last=? WHERE source=?", (now,source))
            else:
                db.execute("UPDATE faults SET review='skipped',target=NULL WHERE id=?", (i,))
    if review:
        send_review(db, get(db,i), review)
    if post:
        sync(db, get(db,i), post)


def send_review(db, item, peer):
    # No raw text, host, cwd, agent identifiers or executable instructions from the failing model.
    summary = json.dumps(item["evidence"], ensure_ascii=False)
    text = ("CrossAgents 故障复核。只分析以下脱敏摘要，不调用工具，不修改环境，不联系其他会话或发布。"
            "独立比较节点环境、厂商、项目与 CrossAgents 缺陷，区分证据、推测和反证。"
            "证据不足请明确说明。建议无副作用的最小对照实验。疑似产品问题请给出中文 Issue 草稿，"
            "含版本、前置条件、最小步骤、预期、实际、原生 CLI 和其他节点对照、复现频率与规避办法。"
            "不能虚构未知事实。故障记录次数不等同复现次数。\n" + summary)
    status = "unknown"
    try:
        out = ev.hub("agents/" + str(uuid.UUID(peer)) + "/messages",
                     {"text":text, "client_message_id":str(uuid.uuid4())})
        if out.get("message_id"):
            status = "sent"
    except Exception:
        pass
    with db:
        db.execute("UPDATE faults SET review=?,target=? WHERE id=?", (status,peer,item["id"]))


def sync(db, item, post=None):
    try:
        issue = tracker.sync(item, post)
        with db:
            if issue:
                db.execute("UPDATE faults SET issue=?,status='linked',armed=NULL WHERE tag=?",
                           (json.dumps(issue),item["tag"]))
            elif item["status"] != "uncertain":
                db.execute("UPDATE faults SET status='not_found' WHERE id=?", (item["id"],))
    except Exception as exc:
        # A negative search cannot disprove a POST while GitHub is indexing.
        uncertain = isinstance(exc,tracker.SubmissionUnknown) or item["status"] == "uncertain"
        with db:
            db.execute("UPDATE faults SET status=? WHERE id=?", ("uncertain" if uncertain else "offline",item["id"]))


def manage(db, args):
    action = args["action"]
    if action == "list":
        return state(db)
    if action == "settings":
        with db:
            db.execute("INSERT OR REPLACE INTO settings VALUES('metrics',?)", ("yes" if args.get("metrics") is True else "no",))
        return state(db)
    if action == "unwatch":
        with db:
            db.execute("DELETE FROM watches WHERE source=?", (args["source"],))
        return state(db)
    if action in ("watch","review"):
        source = args["source"] if action == "watch" else get(db,args["id"])["source"]
        reviewer = args["reviewer"]
        available = agents()
        origin = ev.find_agent(available,source)
        if not ev.eligible(origin,ev.find_agent(available,reviewer)):
            return {"error":"请选择同一节点、同一工作目录中的另一条空闲会话。"}
        with db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM watches WHERE source=? OR reviewer=?", (reviewer,source)).fetchone():
                return {"error":"复核会话不能同时被监听，避免循环调用。"}
            if action == "watch":
                db.execute("INSERT OR REPLACE INTO watches VALUES(?,?,?,?,?)", (source,reviewer,args.get("mode","once"),0,workspace(origin)))
            elif not db.execute("UPDATE faults SET review='sending',target=?,review_at=? WHERE id=? AND coalesce(review,'')!='sending'",
                                (reviewer,int(time.time()),args["id"])).rowcount:
                return {"error":"已有复核请求正在发送。"}
        if action == "review":
            send_review(db, get(db,args["id"]),reviewer)
        return state(db)
    i = args["id"]
    item = get(db,i)
    if action == "probe":
        return {"nodes":ev.probe(item["evidence"]["vendor"])}
    if action == "draft":
        return tracker.report(item,args)
    if action in ("search","track","publish","arm"):
        post = tracker.validate(item,args) if action in ("publish","arm") else None
        with db:
            db.execute("BEGIN IMMEDIATE")
            fresh = get(db,i)
            if fresh["status"] in ("sending","checking") or fresh["armed"]:
                return {"error":"反馈正在处理或已预约，请勿重复操作。"}
            if post and (fresh["issue"] or fresh["closed"] or fresh["status"] == "uncertain"):
                return {"error":"请先核实已有关联、关闭状态或上次提交结果。"}
            other = db.execute("""SELECT issue,status,armed FROM faults WHERE tag=? AND id<>? AND
                               (issue IS NOT NULL OR status IN ('sending','checking','uncertain') OR armed IS NOT NULL)
                               ORDER BY issue IS NOT NULL DESC LIMIT 1""", (fresh["tag"],i)).fetchone()
            if other and not fresh["issue"]:
                if other["issue"]:
                    db.execute("UPDATE faults SET issue=?,status='linked' WHERE id=?", (other["issue"],i))
                    return state(db)
                return {"error":"相同编号已有预约或待确认的请求，请先核对原记录。"}
            now = int(time.time())
            if action == "arm":
                if item["evidence"]["kind"] != "app":
                    return {"error":"仅疑似产品缺陷可预约。"}
                db.execute("UPDATE faults SET armed=?,status='armed',armed_until=? WHERE id=?", (json.dumps(post),now+7*DAY,i))
                return state(db)
            if fresh["status"] != "uncertain":
                db.execute("UPDATE faults SET status=?,started=? WHERE id=?", ("sending" if post else "checking",now,i))
        sync(db,fresh,post)
    elif action in ("disarm","resolve","delete"):
        with db:
            if action == "delete":
                db.execute("DELETE FROM faults WHERE id=? AND coalesce(status,'') NOT IN ('sending','checking')", (i,))
            else:
                db.execute("UPDATE faults SET armed=NULL,closed=?,status=CASE WHEN status='armed' THEN NULL ELSE status END WHERE id=?",
                           (int(action=="resolve"),i))
    else:
        raise ValueError()
    return state(db)


def main():
    req = json.load(sys.stdin.buffer)
    db = connect()
    if req["caller"]["kind"] == "event":
        record(db,req["event"])
    elif req["caller"]["kind"] == "human" and req.get("tool") == "manage":
        try:
            data = manage(db,req["input"])
        except (ValueError, KeyError, TypeError):
            data = {"error":"请刷新记录并确认完整的复现步骤、预期和对照结果。请移除网址、密钥、地址和私人路径。"}
        print(json.dumps(data,allow_nan=False))
    else:
        raise ValueError()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Diagnostics unavailable. Check Python 3, SQLite and Hub state.")
