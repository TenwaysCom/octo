import { WeKnoraWidget } from "../components/WeKnoraWidget.jsx";
import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { createLarkTicketFieldEdits } from "../services/lark-ticket/lark-ticket-field-edits.js";
import { updateLarkTicketNavigationContext } from "../lib/lark-ticket-detail-navigation.js";
import { detectOctoExtension } from "../services/auth/extension-presence.js";
import {
  getWebProfile,
  logoutWebAuthSession,
  startLarkLogin,
} from "../services/auth/lark-auth-api.js";
import { usePluginLogin } from "../hooks/usePluginLogin.js";
import { isLarkClient, loginWithLarkH5 } from "../services/auth/lark-h5-login.js";
import { useKeyboardShortcut } from "../hooks/useKeyboardShortcut.js";
import { countMyOpenGitHubPullRequests } from "../lib/github-pull-request-filters.js";
import { rememberSprintWorkitemPageState } from "../lib/meegle-sprint-workitem-view.js";
import { UnauthenticatedPage, SessionLoadingPage } from "../pages/LoginPage.jsx";
import { rememberLarkAppReturn } from "../lib/lark-ticket-app.js";
import { WorkspaceMetricsContext } from "../components/layout/WorkspaceShell.jsx";
import { WorkspaceSearchProvider } from "../components/layout/WorkspaceSearch.jsx";
import { getPlatformDataList } from "../services/platform-data/platform-data-api.js";
import { appendWorkspaceBreadcrumb, canAccessWorkspaceRoute, getWorkspaceRoute, INTEGRATIONS_ROUTE } from "./routes/workspace-routes.js";

const KeyboardShortcutsPage = lazy(() => import("../pages/KeyboardShortcutsPage.jsx").then((module) => ({ default: module.KeyboardShortcutsPage })));
const LarkTicketDetailPage = lazy(() => import("../pages/LarkTicketDetailPage.jsx").then((module) => ({ default: module.LarkTicketDetailPage })));
const LarkTicketAppPage = lazy(() => import("../pages/LarkTicketAppPage.jsx").then((module) => ({ default: module.LarkTicketAppPage })));
const PlatformListPage = lazy(() => import("../pages/PlatformListPage.jsx").then((module) => ({ default: module.PlatformListPage })));
const MeegleSprintDetailPage = lazy(() => import("../pages/MeegleSprintPages.jsx").then((module) => ({ default: module.MeegleSprintDetailPage })));
const MeegleSprintHistoryPage = lazy(() => import("../pages/MeegleSprintPages.jsx").then((module) => ({ default: module.MeegleSprintHistoryPage })));
const SettingsIntegrationsPage = lazy(() => import("../pages/SettingsIntegrationsPage.jsx").then((module) => ({ default: module.SettingsIntegrationsPage })));
const SyncStatusPage = lazy(() => import("../pages/SyncStatusPage.jsx").then((module) => ({ default: module.SyncStatusPage })));

const WORKSPACE_PAGE_COMPONENTS = {
  "lark-app": LarkTicketAppPage,
  integrations: SettingsIntegrationsPage,
  sync: SyncStatusPage,
  "workspace-roles": lazy(() => import("../pages/WorkspaceRolesPage.jsx")),
  shortcuts: KeyboardShortcutsPage,
  "lark-ticket-detail": LarkTicketDetailPage,
  "lark-tickets": PlatformListPage,
  "meegle-workitems": PlatformListPage,
  "meegle-sprints": MeegleSprintHistoryPage,
  "meegle-sprint-detail": MeegleSprintDetailPage,
  "github-pull-requests": PlatformListPage,
};

class WorkspacePageErrorBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return <main className="session-loading">
        <div className="session-loading__content" role="alert">
          <p>页面加载失败，请刷新页面后重试。</p>
          <button className="primary-button" type="button" onClick={() => window.location.reload()}>刷新页面</button>
        </div>
      </main>;
    }
    return this.props.children;
  }
}

export function App({ apiBaseUrl }) {
  const [status, setStatus] = useState();
  const [isBusy, setIsBusy] = useState(false);
  const [profile, setProfile] = useState();
  const [sessionStatus, setSessionStatus] = useState("checking");
  const [extension, setExtension] = useState({ status: "checking" });
  const [workspaceRoute, setWorkspaceRoute] = useState(() => getWorkspaceRoute(window.location.hash));
  const [breadcrumbs, setBreadcrumbs] = useState(() => appendWorkspaceBreadcrumb([], getWorkspaceRoute(window.location.hash)));
  const [platformListFilterStates, setPlatformListFilterStates] = useState({});
  const [larkTicketNavigationContext, setLarkTicketNavigationContext] = useState(null);
  const ticketFieldEdits = useMemo(() => createLarkTicketFieldEdits({ apiBaseUrl, masterUserId: profile?.user?.id,
    onPatch: (patch) => setLarkTicketNavigationContext((current) => updateLarkTicketNavigationContext(current, patch)),
  }), [apiBaseUrl, profile?.user?.id]);
  useEffect(() => ticketFieldEdits.retain(), [ticketFieldEdits]);
  const [meegleSprintDetailStates, setMeegleSprintDetailStates] = useState({});
  const [githubMyOpenCount, setGithubMyOpenCount] = useState();

  useEffect(() => {
    const onHashChange = () => {
      const nextRoute = getWorkspaceRoute(window.location.hash);
      setWorkspaceRoute(nextRoute);
      setBreadcrumbs((current) => appendWorkspaceBreadcrumb(current, nextRoute));
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (sessionStatus === "checking") {
      document.title = "Tenways Octo";
      return;
    }

    document.title = profile
      ? `${workspaceRoute.title} · Tenways Octo`
      : "登录 · Tenways Octo";
  }, [profile, sessionStatus, workspaceRoute]);

  const checkSession = useCallback(async () => {
    setIsBusy(true);
    try {
      let result = await getWebProfile({ apiBaseUrl });
      if (!result.authenticated && getWorkspaceRoute(window.location.hash).page === "lark-app" && isLarkClient(navigator.userAgent)) {
        result = await loginWithLarkH5(apiBaseUrl);
      }
      setProfile(result.authenticated ? result.profile : undefined);
      setStatus(undefined);
    } catch {
      setProfile(undefined);
      setStatus({ title: "自动登录未完成", text: "请使用下方登录按钮登录 Octo 后继续。" });
    } finally {
      setSessionStatus("checked");
      setIsBusy(false);
    }
  }, [apiBaseUrl]);

  useEffect(() => {
    void checkSession();
  }, [checkSession]);

  useEffect(() => {
    const githubId = profile?.user?.githubId;
    if (!githubId || !profile.workspaceAccess?.modules?.github || workspaceRoute.page === "lark-app") {
      setGithubMyOpenCount(undefined);
      return undefined;
    }

    let active = true;
    void getPlatformDataList({ apiBaseUrl, kind: "github-pull-requests" }).then(
      ({ items }) => { if (active) setGithubMyOpenCount(countMyOpenGitHubPullRequests(items, githubId)); },
      () => { if (active) setGithubMyOpenCount(undefined); },
    );
    return () => { active = false; };
  }, [apiBaseUrl, profile, workspaceRoute.hash]);

  useEffect(() => {
    if (profile) {
      return undefined;
    }

    let active = true;
    void detectOctoExtension().then((result) => {
      if (active) {
        setExtension(result.detected ? { status: "detected", version: result.version } : { status: "missing" });
      }
    });
    return () => { active = false; };
  }, [profile]);

  const logout = useCallback(async () => {
    ticketFieldEdits.dispose({ discardDrafts: true });
    setIsBusy(true);
    await logoutWebAuthSession({ apiBaseUrl });
    setProfile(undefined);
    setStatus({ title: "已退出登录", text: "你的本工作台会话已结束。" });
    setIsBusy(false);
  }, [apiBaseUrl, ticketFieldEdits]);

  const loginWithPlugin = usePluginLogin({
    apiBaseUrl,
    extensionStatus: extension.status,
    setIsBusy,
    setProfile,
    setStatus,
  });

  const savePlatformListFilterState = useCallback((page, filterState) => {
    setPlatformListFilterStates((current) => ({ ...current, [page]: filterState }));
  }, []);

  const saveLarkTicketNavigationContext = useCallback((navigationContext) => {
    setLarkTicketNavigationContext(navigationContext);
  }, []);

  const saveMeegleSprintDetailState = useCallback((sprintName, detailState) => {
    setMeegleSprintDetailStates((current) => rememberSprintWorkitemPageState(current, sprintName, detailState));
  }, []);

  useKeyboardShortcut({
    key: "?",
    enabled: Boolean(profile),
    handler: (event) => {
      event.preventDefault();
      window.location.hash = "#shortcuts";
    },
  });

  const activeWorkspaceRoute = profile && !canAccessWorkspaceRoute(profile.workspaceAccess, workspaceRoute)
    ? INTEGRATIONS_ROUTE
    : workspaceRoute;

  useEffect(() => {
    if (!profile || activeWorkspaceRoute === workspaceRoute) {
      return;
    }
    window.history.replaceState(null, "", activeWorkspaceRoute.hash);
    setWorkspaceRoute(activeWorkspaceRoute);
    setBreadcrumbs((current) => appendWorkspaceBreadcrumb(current, activeWorkspaceRoute));
  }, [activeWorkspaceRoute, profile, workspaceRoute]);

  if (sessionStatus === "checking") {
    return <SessionLoadingPage />;
  }

  if (profile) {
    const WorkspacePage = WORKSPACE_PAGE_COMPONENTS[activeWorkspaceRoute.page];
    return <WorkspaceMetricsContext.Provider value={{ githubMyOpenCount }}>
      <WorkspaceSearchProvider apiBaseUrl={apiBaseUrl} enabled={Boolean(profile.workspaceAccess?.modules?.github || profile.workspaceAccess?.modules?.ticket || profile.workspaceAccess?.modules?.meegle) && activeWorkspaceRoute.page !== "lark-app"}>
      {["lark-tickets", "lark-ticket-detail", "lark-app"].includes(activeWorkspaceRoute.page) && <WeKnoraWidget apiBaseUrl={apiBaseUrl} />}
      <WorkspacePageErrorBoundary key={activeWorkspaceRoute.hash}>
      <Suspense fallback={<SessionLoadingPage message="正在加载页面…" />}>
      <WorkspacePage
        key={activeWorkspaceRoute.hash}
        profile={profile}
        page={activeWorkspaceRoute.page}
        appHash={activeWorkspaceRoute.hash}
        ticketRecordId={activeWorkspaceRoute.ticketRecordId}
        sprintName={activeWorkspaceRoute.sprintName}
        breadcrumbs={breadcrumbs}
        platformListFilterState={platformListFilterStates[activeWorkspaceRoute.page]}
        onPlatformListFilterStateChange={savePlatformListFilterState}
        larkTicketNavigationContext={larkTicketNavigationContext}
        ticketFieldEdits={ticketFieldEdits}
        onLarkTicketNavigationContextChange={saveLarkTicketNavigationContext}
        meegleSprintDetailState={meegleSprintDetailStates[activeWorkspaceRoute.sprintName]}
        onMeegleSprintDetailStateChange={saveMeegleSprintDetailState}
        apiBaseUrl={apiBaseUrl}
        onLogout={() => void logout()}
        onReauthorize={() => startLarkLogin({ apiBaseUrl })}
        isBusy={isBusy}
      />
      </Suspense>
      </WorkspacePageErrorBoundary>
      </WorkspaceSearchProvider>
    </WorkspaceMetricsContext.Provider>;
  }

  return <UnauthenticatedPage
    status={status || (workspaceRoute.page === "lark-app" ? {
      title: "登录 Octo 后查看 Ticket AI",
      text: "请使用你的 Lark 账号登录 Octo。登录后返回此页面，按你的 Octo 权限查看 Ticket 和 AI 分析。",
    } : undefined)}
    isBusy={isBusy}
    extension={extension}
    onLogin={() => {
      rememberLarkAppReturn(window.location.hash, window.sessionStorage);
      startLarkLogin({ apiBaseUrl });
    }}
    onPluginLogin={() => void loginWithPlugin()}
  />;
}
