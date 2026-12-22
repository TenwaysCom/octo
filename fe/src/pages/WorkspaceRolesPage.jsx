import { useCallback, useEffect, useState } from "react";
import { WorkspaceShell } from "../components/layout/WorkspaceShell.jsx";
import { buildApiUrl } from "../app/runtime-config.js";
import "./workspace-roles.css";

const columns = [
  ["ticket", "Lark Ticket", "编辑属性、保存解决方案、标记删除、创建 Meegle 工作项"],
  ["approval", "Approval"], ["github", "GitHub", "关联 PR"], ["meegle", "Meegle"],
  ["data", "Data", "下载 CSV、创建和下载后台导出"], ["general", "General AI"],
  ["kcs", "KCS", "编辑和发布"], ["sync", "数据同步", "手动触发同步"], ["admin", "Admin"],
];
const labels = {
  fields: { form: "表单", people: "人员", opinions: "审批意见", comments: "留言" },
  attachments: { form: "表单附件", timeline: "审批动作附件", comment: "留言附件" },
};
const errors = {
  REVISION_CONFLICT: "另一位管理员已保存更新。请重新加载后再修改。",
  LAST_ADMIN_REQUIRED: "请保留至少一位有效管理员。",
  ADMIN_REQUIRED: "当前账号没有管理权限。",
  INVALID_ROLE_POLICY: "请检查角色名称、权限和用户分配，角色名称不可留空或重复。",
  ROLE_POLICY_TOO_LARGE: "角色配置超出保存大小限制。请减少重复分配或联系管理员。",
  UNKNOWN_USER: "用户列表有变化，请重新加载。",
};
function assigned(policy, id) {
  return policy.assignments.find(row => row.userId === id)?.roleIds ?? [];
}
function toggle(list, id) {
  return list.includes(id) ? list.filter(value => value !== id) : [...list, id];
}
function newRole() {
  return { id: crypto.randomUUID(), name: "", enabled: true, modules: Object.fromEntries(columns.map(([id]) => [id, 0])) };
}
function Level({ name, column: [id, label, extra], value, onChange }) {
  const aria = (name || "新角色") + " · " + label;
  if (!extra) return <input type="checkbox" aria-label={aria} checked={!!value} onChange={e => onChange(Number(e.target.checked))} />;
  return <select aria-label={aria} value={value} onChange={e => onChange(Number(e.target.value))}>
    <option value="0">未授权</option><option value="1">基础</option><option value="2">基础 + 额外</option>
  </select>;
}

export default function WorkspaceRolesPage({ apiBaseUrl, profile, onLogout, isBusy, breadcrumbs }) {
  const [data, setData] = useState();
  const [draft, setDraft] = useState();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [tab, setTab] = useState("角色与权限");
  const [query, setQuery] = useState("");
  const endpoint = buildApiUrl(apiBaseUrl, "/web/workspace-roles");
  const load = useCallback(async () => {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(endpoint, { credentials: "include", cache: "no-store" });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.error?.errorCode);
      const { roles, assignments, approval } = body.data;
      setData(body.data);
      setDraft({ roles, assignments, approval });
    } catch (error) {
      setMessage(errors[error.message] || "权限读取失败，请重试。");
      setData(undefined);
    } finally { setBusy(false); }
  }, [endpoint]);
  useEffect(() => { void load(); }, [load]);
  function changeRole(id, changes) {
    setDraft({ ...draft, roles: draft.roles.map(role => role.id === id ? { ...role, ...changes } : role) });
  }
  function assign(userId, roleId) {
    const roleIds = toggle(assigned(draft, userId), roleId);
    const assignments = draft.assignments.filter(row => row.userId !== userId);
    if (roleIds.length) assignments.push({ userId, roleIds });
    setDraft({ ...draft, assignments });
  }
  async function save() {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(endpoint, { credentials: "include", method: "PUT",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision: data.revision, policy: draft }) });
      if (response.status === 413) throw new Error("ROLE_POLICY_TOO_LARGE");
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.error?.errorCode);
      // A save can also change the current operator's navigation and management access.
      window.location.reload();
    } catch (error) {
      setMessage(errors[error.message] || "未能确认保存结果，请重新加载核对版本。");
      setBusy(false);
    }
  }
  const approvalRoles = draft?.roles.filter(r => r.enabled && (r.modules.approval || r.modules.admin)) ?? [];
  const affected = data?.users.filter(u => u.status === "active" && approvalRoles.some(r => assigned(draft, u.id).includes(r.id))) ?? [];
  const changed = data && ["roles", "assignments", "approval"].some(key => JSON.stringify(data[key]) !== JSON.stringify(draft[key]));
  return <WorkspaceShell user={profile.user} workspaceAccess={profile.workspaceAccess} activePage="workspace-roles" onLogout={onLogout} isBusy={isBusy} breadcrumbs={breadcrumbs}>
    <section className="profile-main workspace-roles">
      <header><div><p className="eyebrow">{data ? data.teamId + " · v" + data.revision : "OCTO"}</p><h1>角色与权限</h1></div>
        <button type="button" className="secondary-button" disabled={busy} onClick={() => { if (!changed || window.confirm("重新加载会丢弃未保存的修改，继续吗？")) void load(); }}>重新加载</button>
        <button type="button" className="primary-button" disabled={busy || !changed} onClick={() => void save()}>保存更改</button></header>
      {message && <p role="alert" className="profile-card__error">{message}</p>}
      {busy && <p role="status">正在同步权限…</p>}
      {data && <fieldset disabled={busy}>
        <nav aria-label="权限设置">{["角色与权限", "用户与角色", "审批内容范围"].map(label =>
          <button type="button" key={label} aria-pressed={tab === label} onClick={() => setTab(label)}>{label}</button>)}</nav>
        {tab === "角色与权限" && <>
          <p>同一用户的角色取并集。勾选 Admin 后拥有全部模块和额外操作，取消后恢复该行单独配置。停用角色会暂停它的全部授权。</p>
          <div className="role-scroll"><table><thead><tr><th>角色名称</th><th>启用</th>{columns.map(([id, label]) => <th key={id}>{label}</th>)}</tr></thead>
            <tbody>{draft.roles.map(role => <tr key={role.id}>
              <th><input aria-label="角色名称" maxLength={80} value={role.name} onChange={e => changeRole(role.id, { name: e.target.value })} /></th>
              <td><input type="checkbox" aria-label={"启用 " + role.name} checked={role.enabled} onChange={e => changeRole(role.id, { enabled: e.target.checked })} /></td>
              {columns.map(column => <td key={column[0]}>{role.modules.admin && column[0] !== "admin" ? "全部" :
                <Level column={column} name={role.name} value={role.modules[column[0]]} onChange={value => changeRole(role.id, { modules: { ...role.modules, [column[0]]: value } })} />}</td>)}
            </tr>)}</tbody></table></div>
          <button type="button" className="secondary-button" onClick={() => setDraft({ ...draft, roles: [...draft.roles, newRole()] })}>＋ 添加角色</button>
          <h3>额外操作</h3>
          <ul>{columns.filter(c => c[2]).map(([id, label, extra]) => <li key={id}><strong>{label}</strong>　{extra}</li>)}</ul>
          <p>业务模块包含本模块的 AI 会话。General AI 仅开放独立会话。Data 仍需身份核验。</p>
        </>}
        {tab === "用户与角色" && <>
          <p>分配任一有效角色即可进入 DSH。撤销最后一个有效角色会收回 DSH 访问权。</p>
          <input type="search" aria-label="搜索用户" placeholder="按姓名或用户 ID 搜索" value={query} onChange={e => setQuery(e.target.value)} />
          <div className="role-scroll"><table><thead><tr><th>Octo 用户</th><th>分配角色</th></tr></thead><tbody>
            {data.users.filter(u => [u.name, u.id].join(" ").toLowerCase().includes(query.trim().toLowerCase())).map(u =>
              <tr key={u.id}><th>{u.name || u.id}<small>{u.id} · {u.status}</small></th><td>
                {draft.roles.map(r => <label key={r.id}><input type="checkbox" disabled={u.status !== "active" && !assigned(draft,u.id).includes(r.id)}
                  checked={assigned(draft, u.id).includes(r.id)} onChange={() => assign(u.id, r.id)} />{r.name || "未命名"}{!r.enabled && "（停用）"}</label>)}
                {!draft.roles.some(r => r.enabled && assigned(draft,u.id).includes(r.id)) && <small>无有效角色</small>}</td></tr>)}
          </tbody></table></div>
        </>}
        {tab === "审批内容范围" && <>
          <h3>共用范围</h3>
          <p>普通角色共用字段和附件设置。附件还要求对应的表单、意见或留言可见。Admin 可以查看接入范围内全部审批内容。所有用户仅能明确引用允许的 AI 字段和选中的合规附件。</p>
          <details open><summary>拥有审批权限的角色和用户（含 Admin）</summary>
            <p>{approvalRoles.map(r => r.name).join("、") || "无角色"}</p>
            <p>{affected.length} 人 · {affected.map(u => u.name || u.id).join("、")}</p></details>
          {Object.entries({ fields: "可见字段", attachments: "可见附件", aiAllowedFields: "AI 可引用字段" }).map(([key,title]) =>
            <section key={key}><h3>{title}</h3>
              {(key === "aiAllowedFields" ? data.aiKeys : Object.keys(labels[key])).map(id =>
                <label key={id}><input type="checkbox" checked={draft.approval[key].includes(id)}
                  onChange={() => setDraft({ ...draft, approval: { ...draft.approval, [key]: toggle(draft.approval[key], id) } })} />{labels[key]?.[id] || id}</label>)}</section>)}
        </>}
      </fieldset>}
    </section>
  </WorkspaceShell>;
}
