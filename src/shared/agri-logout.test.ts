const mockDispatch = jest.fn();
const mockClearSessions = jest.fn();

jest.mock("jimu-core", () => ({
  getAppStore: () => ({
    dispatch: mockDispatch,
    getState: (): {
      portalUrl: string;
      clientId: string;
      user: null;
    } => ({
      portalUrl: "https://sgm.uzspace.uz/portal",
      clientId: "experienceBuilder",
      user: null,
    }),
  }),
  appActions: { userSignOut: () => ({ type: "USER_SIGN_OUT" }) },
  loadArcGISJSAPIModules: () => Promise.reject(new Error("no identity")),
  SessionManager: {
    getInstance: (): {
      getMainSession: () => null;
      clearSessions: () => void;
    } => ({
      getMainSession: (): null => null,
      clearSessions: mockClearSessions,
    }),
  },
}));

import { logoutFromAccount } from "./agri-logout";

describe("logoutFromAccount", () => {
  afterEach(() => {
    localStorage.clear();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  test("warns when local cleanup throws and still starts portal sign-out", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const navigate = jest.fn();
    jest.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    localStorage.setItem("esri_token", "x");

    await logoutFromAccount({ navigate });

    const failures = warn.mock.calls[0]?.[1] as string[];
    expect(String(warn.mock.calls[0]?.[0])).toContain("[AgriLogout]");
    expect(failures).toEqual(
      expect.arrayContaining(["IdentityManager.destroyCredentials"]),
    );
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(String(navigate.mock.calls[0][0])).toContain("/oauth2/signout");
  });

  test("dispatches userSignOut and clears sessions", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    await logoutFromAccount({ navigate: jest.fn() });
    expect(mockDispatch).toHaveBeenCalledWith({ type: "USER_SIGN_OUT" });
    expect(mockClearSessions).toHaveBeenCalled();
  });

  test("without ssoLogoutUrl goes straight to portal signout", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const navigate = jest.fn();
    await logoutFromAccount({ navigate });
    const url = String(navigate.mock.calls[0][0]);
    expect(url.startsWith("https://sgm.uzspace.uz/portal/sharing/rest/oauth2/signout")).toBe(true);
    expect(url).toContain("client_id=experienceBuilder");
  });

  test("ssoLogoutUrl with {redirect_uri} chains IdP -> portal signout", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const navigate = jest.fn();
    await logoutFromAccount({
      navigate,
      ssoLogoutUrl: "https://sso.test/logout?post_logout_redirect_uri={redirect_uri}",
    });
    expect(navigate).toHaveBeenCalledTimes(1);
    const url = String(navigate.mock.calls[0][0]);
    expect(url.startsWith("https://sso.test/logout?post_logout_redirect_uri=")).toBe(true);
    expect(decodeURIComponent(url.split("post_logout_redirect_uri=")[1])).toContain(
      "/oauth2/signout",
    );
  });

  test("ssoLogoutUrl without placeholder logs out IdP in background then portal", async () => {
    jest.useFakeTimers();
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const open = jest.spyOn(window, "open").mockImplementation(() => null);
    const navigate = jest.fn();
    const pending = logoutFromAccount({
      navigate,
      ssoLogoutUrl: "https://sso.test/logout",
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    jest.advanceTimersByTime(2000);
    await pending;
    expect(open).toHaveBeenCalled();
    expect(String(navigate.mock.calls[0][0])).toContain("/oauth2/signout");
    jest.useRealTimers();
  });

  test("clears cached agri stats but keeps unrelated keys", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    localStorage.setItem("agri_v5_pc:region:2025", '{"value":1}');
    localStorage.setItem("agri_v5_pc:veg-recent-days:x", '{"value":2}');
    localStorage.setItem("unrelated_pref", "keep");

    await logoutFromAccount({ navigate: jest.fn() });

    expect(localStorage.getItem("agri_v5_pc:region:2025")).toBeNull();
    expect(localStorage.getItem("agri_v5_pc:veg-recent-days:x")).toBeNull();
    expect(localStorage.getItem("unrelated_pref")).toBe("keep");
  });
});
