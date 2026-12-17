import { React } from "jimu-core";
import type { PortalUserInfo } from "./access-model";

interface UserIdentityProps {
    username: string;
    userInfo: PortalUserInfo | undefined;
    usersLoading: boolean;
    onCopyUsername: (username: string) => Promise<void>;
}

/** User display name (from Portal), copyable username and optional email. */
export function AccessUserIdentity(props: UserIdentityProps) {
    const { username, userInfo, usersLoading, onCopyUsername } = props;

    return (
        <div className="groupIdentity">
            <div className="groupName">
                {usersLoading ? (
                    <span className="groupNameLoading" aria-busy="true" aria-live="polite">
                        Загрузка…
                    </span>
                ) : (
                    userInfo?.fullName ?? "Имя недоступно"
                )}
            </div>

            <button
                type="button"
                className="groupIdCopyButton"
                title="Скопировать username"
                onClick={(event) => {
                    event.stopPropagation();
                    void onCopyUsername(username);
                }}
            >
                {username}
            </button>

            {userInfo?.email ? (
                <div className="groupMembers">{userInfo.email}</div>
            ) : null}
        </div>
    );
}

interface AccessUserRowProps extends UserIdentityProps {
    isSelected: boolean;
    onToggleSelect: () => void;
    onEdit: () => void;
    onDelete: () => void;
}

/** One selectable user row with edit/delete actions. */
export function AccessUserRow(props: AccessUserRowProps) {
    const { isSelected, onToggleSelect, onEdit, onDelete, ...identity } = props;

    return (
        <div className={`groupRow ${isSelected ? "selectedGroup" : ""}`}>
            <input
                type="checkbox"
                className="selectCheckbox"
                checked={isSelected}
                onChange={onToggleSelect}
            />

            <AccessUserIdentity {...identity} />

            <div className="groupActions">
                <button className="miniIconButton" onClick={onEdit}>
                    ✎
                </button>

                <button className="miniIconButton danger" onClick={onDelete}>
                    ×
                </button>
            </div>
        </div>
    );
}
