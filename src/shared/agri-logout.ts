import {
  appActions,
  getAppStore,
  loadArcGISJSAPIModules,
  SessionManager,
  type IMState,
} from "jimu-core";
import { getAgriServiceUrls } from "./agri-service-urls";
import { clearAgriPersistentCache } from "../data/agri-persistent-cache";

/**
 * Logout flow mirrors the Geomodul `LogoutHandler`:
 *   local cleanup -> (optional external SSO IdP logout) -> Portal OAuth signout
 *   -> app page.
 */
export interface AgriLogoutOptions {
  /**
   * External IdP (OneID / SAML / OIDC) logout URL so SSO asks for credentials
   * again after sign-out.
   * If it contains `{redirect_uri}` the redirects are chained:
   * IdP logout -> Portal signout -> app page.
   * Otherwise the IdP logout is opened in a popup (fallback: hidden iframe),
   * followed by the Portal signout.
   */
  ssoLogoutUrl?: string;
  /** Overridable navigation (tests). Defaults to top-or-self `location.assign`. */
  navigate?: (url: string) => void;
}

const REDIRECT_PLACEHOLDER = /\{redirect_uri\}/i;
const REDIRECT_PLACEHOLDER_ALL = /\{redirect_uri\}/gi;
/** How long to wait for the IdP session to close in the popup. */
const IDP_POPUP_WAIT_MS = 1500;

type JimuConfigLike = {
  portalUrl?: string;
  signInPageUrl?: string;
  isDevEdition?: boolean;
  isInPortal?: boolean;
  mountPath?: string;
};

function readJimuConfig(): JimuConfigLike {
  return ((window as Window & { jimuConfig?: unknown }).jimuConfig ||
    {}) as JimuConfigLike;
}

function trimPortalRestSuffix(url: string): string {
  return String(url || "")
    .replace(/\/sharing\/rest\/?$/i, "")
    .replace(/\/$/, "");
}

function getMainSession(): { portal?: unknown; clientId?: string } | null {
  try {
    return (
      (SessionManager.getInstance().getMainSession() as unknown as {
        portal?: unknown;
        clientId?: string;
      } | null) || null
    );
  } catch {
    return null;
  }
}

function getClientId(): string {
  const fromSession = getMainSession()?.clientId;
  if (fromSession) return fromSession;
  try {
    const state = getAppStore().getState() as IMState & { clientId?: string };
    return state?.clientId || "";
  } catch {
    return "";
  }
}

function getPortalBaseUrl(): string {
  const portal = String(getMainSession()?.portal ?? "");
  if (portal) return trimPortalRestSuffix(portal);

  try {
    const state = getAppStore().getState() as IMState & {
      portalUrl?: string;
      appConfig?: { portalUrl?: string };
    };
    const portalUrl = state?.portalUrl || state?.appConfig?.portalUrl || "";
    if (portalUrl) return trimPortalRestSuffix(String(portalUrl));
  } catch {
    /* ignore */
  }

  const fromConfig = readJimuConfig().portalUrl || "";
  if (fromConfig) return trimPortalRestSuffix(String(fromConfig));

  return trimPortalRestSuffix(getAgriServiceUrls().portalUrl);
}

/** Where to return after Portal signout (same as ExB SessionManager.signOut). */
function getAfterSignOutUrl(): string {
  const jimuConfig = readJimuConfig();
  const loc = window.location;
  if (jimuConfig.signInPageUrl) return String(jimuConfig.signInPageUrl);
  if (jimuConfig.isDevEdition) {
    return `${loc.protocol}//${loc.host}${jimuConfig.mountPath || "/"}page/set-portalurl`;
  }
  if (jimuConfig.isInPortal) {
    // without hash / token params
    return `${loc.origin}${loc.pathname}${loc.search}`;
  }
  return `${loc.protocol}//${loc.host}/page/landing`;
}

function buildPortalSignOutUrl(): string {
  const portalUrl = getPortalBaseUrl();
  const clientId = getClientId();
  const redirectUri = encodeURIComponent(getAfterSignOutUrl());
  return clientId
    ? `${portalUrl}/sharing/rest/oauth2/signout?client_id=${encodeURIComponent(clientId)}&redirect_uri=${redirectUri}`
    : `${portalUrl}/sharing/rest/oauth2/signout?redirect_uri=${redirectUri}`;
}

/** Remove every local trace of the session (ExB, ArcGIS JS API, rest-js). */
async function clearLocalAuth(): Promise<string[]> {
  const failures: string[] = [];
  const sm = SessionManager.getInstance() as unknown as {
    clearSessions?: () => void;
    removeAuthInfo?: () => void;
    arcgisJSIM?: { destroyCredentials?: () => void };
  };

  try {
    getAppStore().dispatch(appActions.userSignOut());
  } catch {
    failures.push("appActions.userSignOut");
  }
  try {
    sm.clearSessions?.();
    sm.removeAuthInfo?.();
    sm.arcgisJSIM?.destroyCredentials?.();
  } catch {
    failures.push("SessionManager.clear");
  }
  try {
    const [IdentityManager] = await loadArcGISJSAPIModules([
      "esri/identity/IdentityManager",
    ]);
    IdentityManager.destroyCredentials();
  } catch {
    failures.push("IdentityManager.destroyCredentials");
  }

  const authKeyRe = /(esri|arcgis|oauth|token|credential|session|auth|oneid|sso)/i;
  try {
    sessionStorage.clear();
  } catch {
    failures.push("sessionStorage.clear");
  }
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && authKeyRe.test(k)) keys.push(k);
    }
    keys.forEach((k) => { localStorage.removeItem(k); });
  } catch {
    failures.push("localStorage.removeItem");
  }
  try {
    clearAgriPersistentCache();
  } catch {
    failures.push("localStorage.agriStatsCache");
  }

  // Cookies readable from JS on our domain (esri_auth etc.)
  try {
    const host = window.location.hostname;
    const domains = ["", host, `.${host}`, `.${host.split(".").slice(-2).join(".")}`];
    document.cookie.split(";").forEach((c) => {
      const name = c.split("=")[0]?.trim();
      if (!name || !authKeyRe.test(name)) return;
      domains.forEach((d) => {
        const domainPart = d ? `; domain=${d}` : "";
        document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${domainPart}`;
      });
    });
  } catch {
    failures.push("cookies");
  }

  return failures;
}

/** Close the IdP session without leaving the page (popup; fallback hidden iframe). */
function logoutIdpInBackground(url: string): Promise<void> {
  return new Promise((resolve) => {
    let popup: Window | null = null;
    try {
      popup = window.open(url, "sgm_sso_logout", "width=480,height=520,noopener=no");
    } catch {
      popup = null;
    }

    let iframe: HTMLIFrameElement | null = null;
    if (!popup) {
      try {
        iframe = document.createElement("iframe");
        iframe.style.display = "none";
        iframe.src = url;
        document.body.appendChild(iframe);
      } catch {
        iframe = null;
      }
    }

    window.setTimeout(() => {
      try { popup?.close(); } catch { /* ignore */ }
      try { iframe?.remove(); } catch { /* ignore */ }
      resolve();
    }, IDP_POPUP_WAIT_MS);
  });
}

function assignTopOrSelf(url: string): void {
  try {
    const topWin = window.top;
    if (topWin && topWin !== window) {
      topWin.location.assign(url);
      return;
    }
  } catch {
    /* cross-origin top */
  }
  window.location.assign(url);
}

export async function logoutFromAccount(
  options: AgriLogoutOptions = {},
): Promise<void> {
  const navigate = options.navigate ?? assignTopOrSelf;
  // Build URLs BEFORE clearing the session - portal/clientId may vanish after.
  const portalSignOutUrl = buildPortalSignOutUrl();
  const ssoLogoutUrl = String(options.ssoLogoutUrl || "").trim();

  const failures = await clearLocalAuth();
  if (failures.length) {
    try {
      // eslint-disable-next-line no-console
      console.warn(
        "[AgriLogout] local cleanup incomplete — continuing portal sign-out",
        failures,
      );
    } catch {
      /* ignore */
    }
  }

  if (!ssoLogoutUrl) {
    navigate(portalSignOutUrl);
    return;
  }

  if (REDIRECT_PLACEHOLDER.test(ssoLogoutUrl)) {
    navigate(
      ssoLogoutUrl.replace(
        REDIRECT_PLACEHOLDER_ALL,
        encodeURIComponent(portalSignOutUrl),
      ),
    );
    return;
  }

  await logoutIdpInBackground(ssoLogoutUrl);
  navigate(portalSignOutUrl);
}
