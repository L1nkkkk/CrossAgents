import { useState } from "react";
import type { AccountQuota } from "../types";
import type { HubTransport } from "../transport";
import { extractErrorMessage } from "../store";

type Group = { key: string; primary: AccountQuota; members: AccountQuota[] };
const ref = (a: AccountQuota) => ({ node: a.node || "local", account_id: a.account.id });
const label = (a: AccountQuota) => (a.node_name || a.node || "本机") + " · " + (a.account.label || a.account.id);

export function PoolActions({
  transport,
  members,
  groups,
  refresh,
}: {
  transport: HubTransport;
  members: AccountQuota[];
  groups: Group[];
  refresh: () => void;
}) {
  const [value, select] = useState("");
  const [busy, pending] = useState(false);
  const [error, fail] = useState("");
  const others = groups.filter(
    (g) => g.primary.account.provider === members[0].account.provider && !g.members.some((a) => members.includes(a)),
  );
  if (members.length < 2 && !others.length) return null;
  const merge = others.find((g) => "merge:" + g.key === value);
  const split = members.find((a) => "split:" + JSON.stringify(ref(a)) === value);
  async function submit() {
    if (busy || !(merge || split)) return;
    pending(true);
    fail("");
    try {
      const res = await transport.request(
        "POST",
        "/v1/accounts/groups/" + (merge ? "merge" : "split"),
        merge ? { members: [ref(members[0]), ref(merge.primary)] } : { member: ref(split!) },
      );
      if (res.status === 403) throw Error("更改分组需要管理员权限，可在桌面端的用量页操作。");
      if (res.status >= 400) throw Error(extractErrorMessage(res.status, res.body));
      select("");
      refresh();
    } catch (e) {
      fail(String(e));
    } finally {
      pending(false);
    }
  }
  return (
    <details style={{ fontSize: 13 }}>
      <summary>管理账号分组 · {members.length} 个实例</summary>
      <p>更改分组需要管理员权限。</p>
      {members.map((a) => (
        <p key={JSON.stringify(ref(a))}>
          {label(a)} · {a.node_online === false ? "离线" : "在线"}
        </p>
      ))}
      <select
        aria-label="更改账号分组"
        style={{ width: "100%", padding: 10, fontSize: 16 }}
        value={value}
        disabled={busy}
        onChange={(e) => {
          select(e.target.value);
          fail("");
        }}
      >
        <option value="">选择操作</option>
        {members.length > 1 &&
          members.map((a) => (
            <option key={JSON.stringify(ref(a))} value={"split:" + JSON.stringify(ref(a))}>
              拆出 {label(a)}
            </option>
          ))}
        {others.map((g) => (
          <option key={g.key} value={"merge:" + g.key}>
            合并至 {label(g.primary)}（{g.members.length} 个实例）
          </option>
        ))}
      </select>
      {(merge || split) && (
        <>
          <p>
            {merge ? "两组的所有实例将共用一个额度展示，仅合并同一订阅。" : "此实例将独立显示。"}
            登录信息和会话绑定保持不变。
          </p>
          <button className="chip accent" disabled={busy} onClick={() => void submit()}>
            {merge ? "确认合并分组" : "确认拆分"}
          </button>
        </>
      )}
      {error && (
        <div role="alert" className="error-box">
          {error}
        </div>
      )}
    </details>
  );
}
