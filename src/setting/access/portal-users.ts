import { AGRI_ESRI_REQUEST_TIMEOUT_MS } from "../../shared/agri-http";
import type { PortalUserInfo } from "./access-model";
import type { EsriRequestFunction } from "./portal-groups";

/** Subset of the Portal REST user JSON read by the access settings panel. */
export interface PortalUserJson {
    error?: { message?: string };
    username?: string;
    fullName?: string;
    email?: string;
}

export const getPortalUserInfo = async (
    esriRequest: EsriRequestFunction,
    portalUrl: string,
    username: string,
): Promise<PortalUserInfo> => {
    const encodedUsername = encodeURIComponent(username);
    const userUrl =
        `${portalUrl}/sharing/rest/community/users/${encodedUsername}`;

    try {
        const userResponse = await esriRequest(userUrl, {
            query: { f: "json" },
            responseType: "json",
            timeout: AGRI_ESRI_REQUEST_TIMEOUT_MS,
        });

        const data = userResponse.data as PortalUserJson;

        if (data?.error) {
            throw new Error(data.error.message || "Пользователь недоступен");
        }

        return {
            username,
            fullName: data?.fullName || data?.username || username,
            email: typeof data?.email === "string" ? data.email : null,
        };
    } catch {
        return {
            username,
            fullName: "Имя недоступно",
            email: null,
            isUnavailable: true,
        };
    }
};
