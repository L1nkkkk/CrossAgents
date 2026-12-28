import { test } from "node:test";
import assert from "node:assert/strict";
import { workIndex } from "../../shared/workIndex.ts";
import { recentChatsFirst } from "../../shared/chatRecency.ts";
import { applyAgentEvent } from "../src/store.ts";

test("a human message moves a session up; stale events, metadata and background work do not change its rank", () => {
  const a = {id:"a", created_at:"2026-01-01"};
  const b = {id:"b", created_at:"2026-02-01"};
  const send = (id, ts, kind) => ({type:"agent.input", ts, data:{id, from:{kind}}});
  const events = [send("a","2026-03-01","human"), send("a","2026-01-02","human"),
    send("b","2026-04-01","agent"), {type:"agent.updated",data:{agent:a}}];
  const result = events.reduce(applyAgentEvent,[b,a]).sort(recentChatsFirst);
  assert.deepEqual(result.map(a => a.id), ["a","b"]);
  assert.equal(result[0].last_chat_at, "2026-03-01");
});

test("Work keeps empty groups and orphan runs, combines rounds, and searches across nodes", () => {
  const group = {id:"w",title:"发布",repo:"/repo",node:"windows",updated_at:"2026-01"};
  const rounds = [{id:"2",work_id:"w",title:"Review",created_at:"2026-04",updated_at:"2026-04"},
    {id:"1",work_id:"w",created_at:"2026-01",updated_at:"2026-01"},
    {id:"old",work_id:"deleted",title:"Old run",updated_at:"2026-02"}];
  const groups = [group, {...group,id:"empty",node:"linux"}];
  const rows = workIndex(groups,rounds);
  assert.deepEqual(rows.map(r => r.id), ["w","old","empty"]);
  assert.equal(rows[0].rounds,2);
  assert.equal(rows[0].latest.id,"2");
  assert.equal(workIndex(groups,rounds,"WINDOWS").length,1);
  assert.equal(workIndex(groups,rounds,"review").length,1);
});
