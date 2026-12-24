const HEADER = "X-Engram-Console";

export class AuthError extends Error {
  constructor() { super("Please sign in again."); this.name = "AuthError"; }
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers);
  headers.set(HEADER, "1");
  if (options.body) headers.set("Content-Type", "application/json");
  let response;
  try {
    response = await fetch(path, { ...options, headers, credentials: "same-origin" });
  } catch (err) {
    if (err?.name === "TimeoutError" || /signal timed out/i.test(String(err?.message || ""))) {
      const error = new Error("Request timed out. Please try again.");
      error.name = "TimeoutError";
      throw error;
    }
    throw err;
  }
  if (response.status === 401) throw new AuthError();
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(data.error || `Request failed (${response.status}).`); error.status = response.status; error.code = data.code; throw error; }
  return data;
}

function query(path, params = {}) {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== "" && value !== undefined && value !== null) search.set(key, String(value));
  });
  return `${path}${search.size ? `?${search}` : ""}`;
}
const scoped = workspaceId => ({ headers: workspaceId ? { "X-Engram-Workspace": String(workspaceId) } : {} });
const post = (path, body, workspaceId) => request(path, { ...scoped(workspaceId), method: "POST", body: JSON.stringify(body) });
const patch = (path, body, workspaceId) => request(path, { ...scoped(workspaceId), method: "PATCH", body: JSON.stringify(body) });
const del = (path, workspaceId) => request(path, { ...scoped(workspaceId), method: "DELETE" });

export const api = {
  attention: (params, workspaceId) => request(query("/api/attention", params), { ...scoped(workspaceId), cache: "no-store", signal: AbortSignal.timeout(20000) }),
  attentionRequest: (id, workspaceId) => request(`/api/attention/${encodeURIComponent(id)}`, { ...scoped(workspaceId), cache: "no-store", signal: AbortSignal.timeout(20000) }),
  decideAttention: (id, payload, workspaceId) => post(`/api/attention/${encodeURIComponent(id)}/decision`, payload, workspaceId),
  attentionPush: workspaceId => request("/api/attention/push", { ...scoped(workspaceId), cache: "no-store", signal: AbortSignal.timeout(10000) }),
  subscribeAttentionPush: (payload, workspaceId) => post("/api/attention/push", payload, workspaceId),
  unsubscribeAttentionPush: (payload, workspaceId) => post("/api/attention/push/unsubscribe", payload, workspaceId),
  testAttentionPush: workspaceId => post("/api/attention/push/test", {}, workspaceId),
  executionRuntimes: workspaceId => request("/api/attention/runtimes", { ...scoped(workspaceId), cache: "no-store", signal: AbortSignal.timeout(10000) }),
  pairExecutionRuntime: (payload, workspaceId) => post("/api/attention/runtimes", payload, workspaceId),
  revokeExecutionRuntime: (id, workspaceId) => post(`/api/attention/runtimes/${encodeURIComponent(id)}/revoke`, {}, workspaceId),
  steerExecutionRuntime: (id, payload, workspaceId) => post(`/api/attention/runtimes/${encodeURIComponent(id)}/steer`, payload, workspaceId),
  jobs: (params, workspaceId) => request(query("/api/jobs", params), { ...scoped(workspaceId), cache: "no-store", signal: AbortSignal.timeout(20000) }),
  job: (id, workspaceId) => request(`/api/jobs/${encodeURIComponent(id)}`, { ...scoped(workspaceId), cache: "no-store", signal: AbortSignal.timeout(20000) }),
  sharing: workspaceId => request("/api/sharing", { ...scoped(workspaceId), cache: "no-store" }),
  receivedSharing: (params, workspaceId) => request(query("/api/sharing", params), { ...scoped(workspaceId), cache: "no-store", signal: AbortSignal.timeout(10000) }),
  sharingPreview: (payload, workspaceId) => post("/api/sharing/preview", payload, workspaceId),
  sharingCommit: (payload, workspaceId) => post("/api/sharing/commit", payload, workspaceId),
  revokeSharing: (id, workspaceId) => request(`/api/sharing/${encodeURIComponent(id)}`, { ...scoped(workspaceId), method: "DELETE" }),
  rotateSharingToken: (id, workspaceId) => post(`/api/sharing/${encodeURIComponent(id)}/agent-token`, {}, workspaceId),
  linkedWorkspaces: workspaceId => request("/api/linked-workspaces", { ...scoped(workspaceId), cache: "no-store" }),
  linkWorkspace: (payload, workspaceId) => post("/api/linked-workspaces", payload, workspaceId),
  unlinkWorkspace: (id, workspaceId) => request(query("/api/linked-workspaces", { id }), { ...scoped(workspaceId), method: "DELETE" }),
  approvals: workspaceId => request("/api/approvals", { ...scoped(workspaceId), cache: "no-store" }),
  previewApproval: (id, workspaceId) => post(`/api/approvals/${encodeURIComponent(id)}/preview`, {}, workspaceId),
  approveRequest: (id, payload, workspaceId) => post(`/api/approvals/${encodeURIComponent(id)}/approve`, payload, workspaceId),
  declineRequest: (id, workspaceId) => post(`/api/approvals/${encodeURIComponent(id)}/decline`, {}, workspaceId),
  revokeApprovalGrant: (id, workspaceId) => request(`/api/approvals/grants/${encodeURIComponent(id)}`, { ...scoped(workspaceId), method: "DELETE" }),
  shareRules: workspaceId => request("/api/share/rules", { ...scoped(workspaceId), cache: "no-store" }),
  renewShareRule: (id, workspaceId) => post(`/api/share/rules/${encodeURIComponent(id)}/renew`, {}, workspaceId),
  stopShareRule: (id, workspaceId) => request(`/api/share/rules/${encodeURIComponent(id)}`, { ...scoped(workspaceId), method: "DELETE" }),
  plans: () => request("/api/plans"),
  signupPolicy: () => request("/api/signup-policy", { cache: "no-store", signal: AbortSignal.timeout(10000) }),
  analytics: (days, workspaceId) => request(`/api/admin/analytics?days=${encodeURIComponent(days)}`, { ...scoped(workspaceId), cache: "no-store", signal: AbortSignal.timeout(20000) }),
  agentUsage: workspaceId => request("/api/agent-usage", { ...scoped(workspaceId), cache: "no-store", signal: AbortSignal.timeout(10000) }),
  signupInvites: workspaceId => request("/api/admin/signup-invites", scoped(workspaceId)),
  issueSignupInvite: (payload, workspaceId) => post("/api/admin/signup-invites", payload, workspaceId),
  signupInviteLink: (id, workspaceId) => request(`/api/admin/signup-invites/${encodeURIComponent(id)}/link`, { ...scoped(workspaceId), method: "POST", body: "{}", cache: "no-store" }),
  sendSignupInvite: (id, workspaceId) => request(`/api/admin/signup-invites/${encodeURIComponent(id)}/send`, { ...scoped(workspaceId), method: "POST", body: "{}", cache: "no-store" }),
  revokeSignupInvite: (id, workspaceId) => post(`/api/admin/signup-invites/${encodeURIComponent(id)}/revoke`, {}, workspaceId),
  billing: workspaceId => request("/api/billing", scoped(workspaceId)),
  jev: workspaceId => request("/api/jev", { ...scoped(workspaceId), cache: "no-store" }),
  saveJev: (settings, workspaceId) => request("/api/jev", { ...scoped(workspaceId), method: "PUT", body: JSON.stringify(settings) }),
  checkout: (plan, workspaceId) => post("/api/billing/checkout", { plan }, workspaceId),
  billingPortal: workspaceId => post("/api/billing/portal", {}, workspaceId),
  members: workspaceId => request("/api/members", scoped(workspaceId)),
  renameWorkspace: (name, workspaceId) => request("/api/workspace", { ...scoped(workspaceId), method: "PUT", body: JSON.stringify({ name }) }),
  invite: (email, workspaceId) => post("/api/invites", { email, role: "member" }, workspaceId),
  removeMember: (email, workspaceId) => request("/api/members", { ...scoped(workspaceId), method: "DELETE", body: JSON.stringify({ email }) }),
  savePolicies: (policies, workspaceId) => request("/api/policies", { ...scoped(workspaceId), method: "PUT", body: JSON.stringify({ policies }) }),
  setTokenWrite: (name, canWrite, workspaceId) => post("/api/tokens/write", { name, canWrite }, workspaceId),
  setTokenSource: (payload, workspaceId) => post("/api/tokens/source", payload, workspaceId),
  showcase: workspaceId => request("/api/showcase", scoped(workspaceId)),
  saveShowcase: (profile, workspaceId) => request("/api/showcase", { ...scoped(workspaceId), method: "PUT", body: JSON.stringify(profile) }),
  me: workspaceId => request("/api/me", { ...scoped(workspaceId), cache: "no-store" }),
  provisioning: workspaceId => request("/api/provisioning", scoped(workspaceId)),
  onboarding: workspaceId => request("/api/onboarding", { ...scoped(workspaceId), signal: AbortSignal.timeout(10000) }),
  login: token => post("/api/session", { token }),
  logout: () => request("/api/session", { method: "DELETE" }),
  loginEmail: email => post("/api/login/email", { email }),
  createOrg: payload => post("/api/orgs", payload),
  acceptInvite: token => post("/api/invites/accept", { token }),
  switchOrg: orgId => post("/api/session/switch", { orgId }),
  actions: (params, workspaceId) => request(query("/api/actions", params), { headers: workspaceId ? { "X-Engram-Workspace": String(workspaceId) } : {} }),
  activities: (params, workspaceId) => request(query("/api/activities", params), { headers: workspaceId ? { "X-Engram-Workspace": String(workspaceId) } : {} }),
  activity: (id, workspaceId) => request(`/api/activities/${encodeURIComponent(id)}`, { headers: workspaceId ? { "X-Engram-Workspace": String(workspaceId) } : {} }),
  pages: (params, workspaceId) => request(query("/api/pages", params), { headers: workspaceId ? { "X-Engram-Workspace": String(workspaceId) } : {} }),
  search: (params, workspaceId) => request(query("/api/search", params), scoped(workspaceId)),
  page: (slug, workspaceId) => request(query("/api/page", { slug }), { headers: workspaceId ? { "X-Engram-Workspace": String(workspaceId) } : {} }),
  capture: (payload, workspaceId) => post("/api/capture", payload, workspaceId),
  tokens: workspaceId => request("/api/tokens", scoped(workspaceId)),
  connections: workspaceId => request("/api/connections", { ...scoped(workspaceId), signal: AbortSignal.timeout(5000) }),
  manageConnection: (id, action, workspaceId) => post("/api/connections", { id, action }, workspaceId),
  saveAgentIdentity: (body, workspaceId) => post("/api/agent-identities", body, workspaceId),
  wiring: workspaceId => request("/api/wiring", scoped(workspaceId)),
  mintToken: (payload, workspaceId) => post("/api/tokens", payload, workspaceId),
  device: (code, workspaceId) => request(query("/api/device", { code }), { ...scoped(workspaceId), cache: "no-store" }),
  approveDevice: (userCode, workspaceId) => post("/api/device/approve", { userCode }, workspaceId),
  denyDevice: (userCode, workspaceId) => post("/api/device/deny", { userCode }, workspaceId),
  revokeToken: (name, workspaceId) => post("/api/tokens/revoke", { name }, workspaceId),
  insights: (params, workspaceId) => request(query("/api/insights", params), scoped(workspaceId)),
  runInsights: (payload, workspaceId) => post("/api/insights", payload, workspaceId),
  reviews: (params, workspaceId) => request(query("/api/review", params), scoped(workspaceId)),
  review: (id, workspaceId) => request(query("/api/review/item", { id }), scoped(workspaceId)),
  resolveReview: (id, action, workspaceId) => post(`/api/review/${action}`, { id }, workspaceId),
  tasks: (params, workspaceId) => request(query("/api/tasks", params), { ...scoped(workspaceId), cache: "no-store" }),
  task: (id, workspaceId) => request(`/api/tasks/${encodeURIComponent(id)}`, { ...scoped(workspaceId), cache: "no-store" }),
  exportTasks: (params, workspaceId) => request(query("/api/tasks/export", params), { ...scoped(workspaceId), cache: "no-store" }),
  closeTask: (id, workspaceId) => post(`/api/tasks/${encodeURIComponent(id)}/close`, {}, workspaceId),
  reopenTask: (id, workspaceId) => post(`/api/tasks/${encodeURIComponent(id)}/reopen`, {}, workspaceId),
  deleteTask: (id, workspaceId) => request(`/api/tasks/${encodeURIComponent(id)}`, { ...scoped(workspaceId), method: "DELETE" }),
  restoreTask: (id, workspaceId) => post(`/api/tasks/${encodeURIComponent(id)}/restore`, {}, workspaceId),
  spheres: workspaceId => request("/api/spheres", { ...scoped(workspaceId), cache: "no-store" }),
  createSphere: (payload, workspaceId) => post("/api/spheres", payload, workspaceId),
  compileSpherePolicy: (payload, workspaceId) => post("/api/spheres/policies/compile", payload, workspaceId),
  createSpherePolicy: (payload, workspaceId) => post("/api/spheres/policies", payload, workspaceId),
  setSpherePolicyEnabled: (id, enabled, workspaceId) => patch(`/api/spheres/policies/${encodeURIComponent(id)}`, { enabled }, workspaceId),
  deleteSpherePolicy: (id, workspaceId) => del(`/api/spheres/policies/${encodeURIComponent(id)}`, workspaceId),
  resolveQuarantine: (id, payload, workspaceId) => post(`/api/spheres/quarantine/${encodeURIComponent(id)}/resolve`, payload, workspaceId),
  interopConnections: workspaceId => request("/api/interop/connections", { ...scoped(workspaceId), cache: "no-store" }),
  updateConnectionScopes: (connectionId, payload, workspaceId) => patch(`/api/interop/connections/${encodeURIComponent(connectionId)}/scopes`, payload, workspaceId),
  interopProfiles: workspaceId => request("/api/interop/profiles", { ...scoped(workspaceId), cache: "no-store" }),
  createInteropProfile: (payload, workspaceId) => post("/api/interop/profiles", payload, workspaceId),
  deleteInteropProfile: (slug, workspaceId) => del(`/api/interop/profiles/${encodeURIComponent(slug)}`, workspaceId),
  workboardCanvases: (params, workspaceId) => request(query("/api/workboard/canvases", params), { ...scoped(workspaceId), cache: "no-store" }),
  workboardCanvas: (id, workspaceId) => request(`/api/workboard/canvases/${encodeURIComponent(id)}`, { ...scoped(workspaceId), cache: "no-store" }),
  saveWorkboardCanvas: (payload, workspaceId) => post("/api/workboard/canvases", payload, workspaceId),
  resolveWorkboardConflict: (id, payload, workspaceId) => post(`/api/workboard/canvases/${encodeURIComponent(id)}/resolve`, payload, workspaceId),
  promoteWorkboardCanvas: (id, payload, workspaceId) => post(`/api/workboard/canvases/${encodeURIComponent(id)}/promote`, payload, workspaceId),
};

// Callbacks retain the workspace that created them, even if the session cookie
// changes before a request reaches the server. The server verifies this header.
export function workspaceApi(workspaceId) {
  const methods = [
    "linkedWorkspaces", "linkWorkspace", "unlinkWorkspace", "approvals", "previewApproval", "approveRequest", "declineRequest", "revokeApprovalGrant",
    "shareRules", "renewShareRule", "stopShareRule", "analytics", "sharing", "sharingPreview", "sharingCommit", "revokeSharing", "rotateSharingToken",
    "jev", "saveJev", "renameWorkspace", "signupInvites", "issueSignupInvite", "signupInviteLink", "sendSignupInvite", "revokeSignupInvite", "provisioning", "onboarding",
    "billing", "checkout", "billingPortal", "members", "invite", "removeMember", "savePolicies", "setTokenWrite", "setTokenSource", "showcase", "saveShowcase",
    "actions", "activities", "activity", "pages", "search", "page", "capture", "tokens", "connections", "wiring", "mintToken", "revokeToken",
    "device", "approveDevice", "denyDevice", "insights", "runInsights", "reviews", "review", "resolveReview", "tasks", "task", "exportTasks",
    "closeTask", "reopenTask", "deleteTask", "restoreTask",
    "spheres", "createSphere", "compileSpherePolicy", "createSpherePolicy", "setSpherePolicyEnabled", "deleteSpherePolicy", "resolveQuarantine",
    "interopConnections", "updateConnectionScopes", "interopProfiles", "createInteropProfile", "deleteInteropProfile",
    "workboardCanvases", "workboardCanvas", "saveWorkboardCanvas", "resolveWorkboardConflict", "promoteWorkboardCanvas",
  ];
  return Object.fromEntries([...methods, "manageConnection", "saveAgentIdentity", "receivedSharing", "attention", "attentionRequest", "decideAttention", "attentionPush", "subscribeAttentionPush", "unsubscribeAttentionPush", "testAttentionPush", "executionRuntimes", "pairExecutionRuntime", "revokeExecutionRuntime", "steerExecutionRuntime", "jobs", "job", "agentUsage"].map(name => [name, (...args) => api[name](...args, workspaceId)]));
}
