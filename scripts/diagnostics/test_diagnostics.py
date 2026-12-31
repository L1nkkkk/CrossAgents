import json
import os
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[2]/"extensions"/"diagnostics"))
import main
import evidence as ev
import tracker

SRC, PEER, NODE = [str(uuid.uuid4()) for _ in range(3)]
SECRET = "PRIVATE /home/private 127.0.0.1:7890 sk-secretfake"
PANIC = "thread 'main' panicked at crates/hub/src/api.rs:41 " + SECRET


class Diagnostics(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        data = self.root / "diagnostics"
        data.mkdir()
        self.start(patch.dict(os.environ,CROSSAGENTS_EXTENSION_DATA=str(data)))
        self.db = main.connect()
        self.addCleanup(self.db.close)
        self.cli = dict(name="codex", installed=True, version="1.2.3")
        self.node = dict(id=NODE, name="Private", os="windows", arch="x86_64", online=True,
                         connected_at="now", plugins=[self.cli], capabilities=["plugin_ops"])
        self.agents = [dict(id=a, cwd="/home/private", status="idle", node=NODE, plugin="codex") for a in (SRC, PEER)]
        self.messages = []
        self.start(patch.object(ev,"hub",side_effect=self.fake_hub))
        self.gh = self.start(patch.object(tracker,"github",side_effect=AssertionError("unapproved network request")))

    def start(self, obj):
        self.addCleanup(obj.stop)
        return obj.start()

    def fake_hub(self,path,body=None):
        if path=="info":return dict(version="0.4.14")
        if path=="nodes":return dict(nodes=[self.node])
        if path=="agents":return dict(agents=self.agents)
        if path=="plugins?node="+NODE:return dict(plugins=[dict(name="codex",cli=self.cli)])
        if path=="agents/"+PEER+"/messages":
            self.messages.append(body)
            return dict(message_id=str(uuid.uuid4()))
        raise AssertionError(path)

    def event(self, msg=PANIC, eid=None):
        main.record(self.db,dict(type="agent.error",id=eid or str(uuid.uuid4()),data=dict(id=SRC,message=msg)))

    def call(self,action,**kwargs):
        return main.manage(self.db,dict(action=action,**kwargs))

    def item(self):
        return self.call("list")["items"][0]

    def prepared(self):
        fields=dict(id=self.item()["id"],steps="1. 启动测试 Hub\n2. 发送最小输入",expected="得到响应",control="原生正常，复现 2/2")
        return dict(fields, approved=self.call("draft",**fields)["approved"])

    def test_only_canonical_errors_and_dedup(self):
        main.record(self.db,dict(type="agent.exited"))
        self.event(eid="one")
        self.event(eid="one")
        self.event(eid="two")
        x=self.item()
        self.assertEqual((x["count"],x["evidence"]["kind"]),(2,"app"))
        self.assertFalse(self.messages)
        self.gh.assert_not_called()
        self.assertNotIn("PRIVATE",json.dumps(x))
        self.call("resolve",id=x["id"])
        self.event()
        self.assertFalse(self.item()["closed"])
        self.call("delete",id=x["id"])
        self.assertFalse(self.call("list")["items"])

    def test_scopes_and_prompt(self):
        self.call("watch",source=SRC,reviewer=PEER)
        self.assertIn("error",self.call("watch",source=PEER,reviewer=SRC))
        self.event();self.event()
        self.assertEqual(len(self.messages),1)
        self.assertNotIn("private", self.messages[0]["text"].lower())
        self.assertNotIn("127.0", self.messages[0]["text"])
        self.assertFalse(self.call("list")["watch"])
        self.agents[1]["node"]="different"
        self.assertIn("error",self.call("review",reviewer=PEER,id=self.item()["id"]))

    def test_persistent_budget_and_busy_target(self):
        self.call("watch",source=SRC,reviewer=PEER,mode="continuous")
        self.db.close()
        self.db=main.connect()
        self.addCleanup(self.db.close)
        self.agents[1]["status"]="running"
        self.event()
        self.assertEqual(self.item()["review"],"skipped")
        self.agents[1]["status"]="idle"
        self.event();self.event("not logged in")
        self.assertEqual(len(self.messages),1)
        self.call("unwatch",source=SRC)

    def test_resource_freshness_and_probe(self):
        folder=self.root/"node-monitor"
        folder.mkdir()
        def sample(delta,connection):
            raw={"records":{NODE:dict(at=time.time()-delta,connected=connection,sample=dict(total=100,used=30,cpu=99,token=SECRET))}}
            (folder/"snapshot.json").write_text(json.dumps(raw))
        sample(1,"now")
        self.event()
        self.assertFalse(self.item()["evidence"]["metrics"])
        self.call("settings",metrics=True)
        self.event()
        self.assertEqual(self.item()["evidence"]["metrics"]["ram"],30)
        self.assertNotIn("PRIVATE",str(self.item()))
        sample(35,"now")
        self.assertFalse(ev.metrics(self.node))
        sample(1,"old")
        self.assertFalse(ev.metrics(self.node))
        x=self.call("probe",id=self.item()["id"])["nodes"][0]
        self.assertTrue(x["canCheck"])
        self.assertEqual(x["reported"],x["hub"])
        self.node["online"]=False
        self.assertNotIn("hub",self.call("probe",id=self.item()["id"])["nodes"][0])

    def test_immutable_approval_and_no_external_calls_for_drafts(self):
        self.event()
        args=self.prepared()
        args["steps"]="edited"
        with self.assertRaises(ValueError): self.call("publish",**args)
        args["steps"]=SECRET
        args["approved"]=self.call("draft",**args)["approved"]
        with self.assertRaises(ValueError): self.call("arm",**args)
        self.gh.assert_not_called()

    def test_publish_once_on_exact_recurrence_and_follow_state(self):
        self.event()
        args=self.prepared()
        self.call("arm",**args)
        self.event("not logged in")
        self.gh.assert_not_called()
        self.gh.side_effect=[{"items":[],"total_count":0},{"number":13,"state":"open"},{"number":13,"state":"closed"}]
        self.event();self.event()
        self.assertEqual(self.gh.call_count,2)
        self.assertNotIn(SECRET,str(self.gh.call_args_list))
        self.call("track",id=args["id"])
        self.assertEqual(main.get(self.db,args["id"])["issue"]["state"],"closed")

    def test_existing_issue_and_ambiguous_post(self):
        self.event()
        args=self.prepared()
        self.gh.side_effect=[{"items":[{"number":20,"state":"open","body":"CA-DIAG-"+self.item()["tag"]}]}]
        self.call("publish",**args)
        self.assertEqual(self.gh.call_count,1)
        self.assertEqual(self.item()["issue"]["number"],20)
        self.event("not logged in")
        args=self.prepared()
        self.assertIn("error",self.call("arm",**args))
        self.gh.side_effect=[{"items":[],"total_count":0},TimeoutError()]
        self.call("publish",**args)
        self.assertEqual(self.item()["status"],"uncertain")
        self.assertIn("error",self.call("publish",**args))
        self.assertEqual(self.gh.call_count,3)

    def test_expiry_and_eviction(self):
        self.event()
        args=self.prepared()
        with self.db:
            self.db.execute("UPDATE faults SET last=last-?",(8*main.DAY,))
        self.call("arm",**args)
        for i in range(103):
            self.event("network issue "+str(i))
        self.assertTrue(main.get(self.db,args["id"])["armed"])
        self.assertEqual(len(self.call("list")["items"]),100)
        self.db.execute("UPDATE faults SET armed_until=0")
        self.event()
        self.assertEqual(main.get(self.db,args["id"])["status"],"expired")
        self.gh.assert_not_called()

    def test_cross_session_reservation(self):
        self.event()
        args=self.prepared()
        self.call("arm",**args)
        self.agents[0]["cwd"]="/different"
        self.event()
        second=next(x for x in self.call("list")["items"] if x["id"]!=args["id"])
        fields={**args,"id":second["id"]}
        fields["approved"]=self.call("draft",**fields)["approved"]
        self.assertIn("error",self.call("publish",**fields))
        self.gh.assert_not_called()
        self.agents[0]["cwd"]="/home/private"
        self.gh.side_effect=[{"items":[],"total_count":0},{"number":3,"state":"open"}]
        self.event()
        self.assertEqual(main.get(self.db,second["id"])["issue"]["number"],3)

    def test_interrupted_submission_and_negative_search(self):
        self.event()
        args=self.prepared()
        with self.db:
            self.db.execute("UPDATE faults SET status='sending',review='sending'")
        self.db.close()
        self.db=main.connect()
        self.addCleanup(self.db.close)
        self.assertEqual(self.item()["review"],"unknown")
        self.gh.side_effect=[TimeoutError(),{"items":[],"total_count":0}]
        for _ in range(2):
            self.call("search",id=args["id"])
            self.assertEqual(self.item()["status"],"uncertain")
            self.assertIn("error",self.call("publish",**args))
        self.assertEqual(self.gh.call_count,2)

    def test_classification(self):
        for text,kind in [("error: ENOSPC","disk"),("ECONNRESET 127.0.0.1:80","local"),
                          ("agent error: connection closed (code -32099)","transport"),("exit code 3","crash"),("exit code 0","unknown"),("could not compile","project"),
                          ("http 401","auth"),("HTTP 429","quota"),("assertion failed","unknown"),
                          ("has uncommitted changes on main. Landing refused","conflict")]:
            self.assertEqual(ev.classify(text)["kind"],kind)

if __name__=="__main__":
    unittest.main()
