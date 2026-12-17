import { React, getAppStore } from "jimu-core";
import { loadArcGISJSAPIModules } from "jimu-arcgis";
import {
    getConfigUserIds,
    type AccessConfig,
    type PortalUserInfo,
} from "./access-model";
import type { EsriRequestFunction } from "./portal-groups";
import { getPortalUserInfo } from "./portal-users";

export interface PortalUsersState {
    usersInfo: Record<string, PortalUserInfo>;
    usersLoading: boolean;
}

/** Loads Portal fullName / email for every username referenced by the config. */
export function usePortalUsers(config: AccessConfig): PortalUsersState {
    const [usersInfo, setUsersInfo] = React.useState<Record<string, PortalUserInfo>>({});
    const [usersLoading, setUsersLoading] = React.useState<boolean>(false);

    const configRef = React.useRef<AccessConfig>(config);
    configRef.current = config;

    const userIdsSignature = getConfigUserIds(config).join("|");

    React.useEffect(() => {
        let isCancelled = false;

        const loadUsersInfo = async (): Promise<void> => {
            const userIds = getConfigUserIds(configRef.current);

            if (userIds.length === 0) {
                setUsersInfo({});
                return;
            }

            const portalUrl = getAppStore().getState()?.portalUrl;

            if (!portalUrl) {
                return;
            }

            setUsersLoading(true);

            try {
                const [esriRequest] = await loadArcGISJSAPIModules([
                    "esri/request",
                ]) as [EsriRequestFunction];

                const result = await Promise.all(
                    userIds.map((username) =>
                        getPortalUserInfo(esriRequest, portalUrl, username)
                    )
                );

                if (!isCancelled) {
                    const mapped = result.reduce<Record<string, PortalUserInfo>>(
                        (value, item) => ({ ...value, [item.username]: item }),
                        {}
                    );

                    setUsersInfo(mapped);
                }
            } finally {
                if (!isCancelled) {
                    setUsersLoading(false);
                }
            }
        };

        void loadUsersInfo();

        return () => {
            isCancelled = true;
        };
    }, [userIdsSignature]);

    return { usersInfo, usersLoading };
}
