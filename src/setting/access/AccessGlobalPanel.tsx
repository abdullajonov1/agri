import { React } from "jimu-core";
import { makeGlobalGroupKey, makeGlobalUserKey } from "./access-model";
import { AccessGroupRow } from "./AccessGroupRow";
import { AccessUserRow } from "./AccessUserRow";
import type { AccessSettingController } from "./use-access-setting";

interface PanelProps {
    ctl: AccessSettingController;
}

/** Bulk "delete selected groups" bar shown while any group checkbox is set. */
export function SelectedGroupsBar({ ctl }: PanelProps) {
    if (ctl.selectedGroupKeys.length === 0) return null;

    return (
        <div className="bulkActionBar">
            <span>Выбрано групп: {ctl.selectedGroupKeys.length}</span>

            <button className="dangerButtonSmall" onClick={ctl.deleteSelectedGroups}>
                Delete selected / Удалить выбранные
            </button>
        </div>
    );
}

/** Bulk "delete selected users" bar shown while any user checkbox is set. */
export function SelectedUsersBar({ ctl }: PanelProps) {
    if (ctl.selectedUserKeys.length === 0) return null;

    return (
        <div className="bulkActionBar">
            <span>Выбрано пользователей: {ctl.selectedUserKeys.length}</span>

            <button className="dangerButtonSmall" onClick={ctl.deleteSelectedUsers}>
                Delete selected / Удалить выбранные
            </button>
        </div>
    );
}

/** Right-hand panel for the "Full access" pseudo-field (1=1 groups/users). */
export function AccessGlobalPanel({ ctl }: PanelProps) {
    const { config, selectedGroupKeys, selectedUserKeys } = ctl;
    const fullAccessGroups = config.fullAccessGroups ?? [];
    const fullAccessUsers = config.fullAccessUsers ?? [];

    return (
        <>
            <div className="rightHeader">
                <div>
                    <div className="rightTitle">Full access / Полный доступ</div>
                    <div className="rightField">Условие: 1=1</div>
                </div>

                <div className="rightHeaderActions">
                    <button className="smallButton" onClick={ctl.openAddGlobalGroup}>
                        + Add group / Добавить группу
                    </button>
                    <button className="smallButton" onClick={ctl.openAddGlobalUser}>
                        + Add user / Добавить пользователя
                    </button>
                </div>
            </div>

            <div className="rulesArea">
                <SelectedGroupsBar ctl={ctl} />
                <SelectedUsersBar ctl={ctl} />

                {fullAccessGroups.length === 0 && fullAccessUsers.length === 0 ? (
                    <div className="emptyRules">
                        Группы и пользователи полного доступа ещё не добавлены
                    </div>
                ) : (
                    <>
                        {fullAccessGroups.map((group, index) => {
                            const groupKey = makeGlobalGroupKey(index);

                            return (
                                <AccessGroupRow
                                    key={`group_${group}_${index}`}
                                    groupId={group}
                                    groupInfo={ctl.groupsInfo[group]}
                                    groupsLoading={ctl.groupsLoading}
                                    onCopyGroupId={ctl.copyGroupId}
                                    isSelected={selectedGroupKeys.includes(groupKey)}
                                    onToggleSelect={() => { ctl.toggleGroupSelect(groupKey); }}
                                    onEdit={() => { ctl.openEditGlobalGroup(index, group); }}
                                    onDelete={() =>
                                        { ctl.setDialog({
                                            type: "deleteGlobalGroup",
                                            payload: { groupIndex: index },
                                        }); }
                                    }
                                />
                            );
                        })}

                        {fullAccessUsers.map((username, index) => {
                            const userKey = makeGlobalUserKey(index);

                            return (
                                <AccessUserRow
                                    key={`user_${username}_${index}`}
                                    username={username}
                                    userInfo={ctl.usersInfo[username]}
                                    usersLoading={ctl.usersLoading}
                                    onCopyUsername={ctl.copyUsername}
                                    isSelected={selectedUserKeys.includes(userKey)}
                                    onToggleSelect={() => { ctl.toggleUserSelect(userKey); }}
                                    onEdit={() => { ctl.openEditGlobalUser(index, username); }}
                                    onDelete={() =>
                                        { ctl.setDialog({
                                            type: "deleteGlobalUser",
                                            payload: { userIndex: index },
                                        }); }
                                    }
                                />
                            );
                        })}
                    </>
                )}
            </div>
        </>
    );
}
