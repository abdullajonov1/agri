import type {
    AccessConfig,
    AccessFieldRule,
    AccessRule,
    RuleOperator,
} from "../../shared/agri-access-config";
import { toPlainDeep } from "../plain-value";

export type { AccessConfig, AccessFieldRule, AccessRule, RuleOperator };

export type PortalGroupInfo = {
    id: string;
    title: string;
    usersCount: number | null;
    isUnavailable?: boolean;
};

export type PortalUserInfo = {
    username: string;
    fullName: string;
    email: string | null;
    isUnavailable?: boolean;
};

export type DialogType =
    | "addField"
    | "editField"
    | "deleteField"
    | "addRule"
    | "editRule"
    | "deleteRule"
    | "addGroup"
    | "editGroup"
    | "deleteGroup"
    | "addGlobalGroup"
    | "editGlobalGroup"
    | "deleteGlobalGroup"
    | "addUser"
    | "editUser"
    | "deleteUser"
    | "addGlobalUser"
    | "editGlobalUser"
    | "deleteGlobalUser";

export interface DialogPayload {
    fieldId?: string;
    ruleId?: string;
    groupIndex?: number;
    userIndex?: number;
}

export type DialogState = null | {
    type: DialogType;
    payload?: DialogPayload;
};

/** Raw rule-form values, before validation/trimming. */
export interface RuleFormValues {
    operator: RuleOperator;
    value: string;
    from: string;
    to: string;
    values: string[];
}

export const GLOBAL_ACCESS_ID = "__global_access__";

export const makeId = (): string => {
    return `${Date.now()}_${Math.random().toString(16).slice(2)}`;
};

export const defaultAccessConfig: AccessConfig = {
    fullAccessGroups: [],
    fullAccessUsers: [],
    rules: [],
};

type LooseRecord = Record<string, unknown>;

export const normalizeOperator = (operator: unknown): RuleOperator => {
    if (operator === "equal") return "equal";
    if (operator === "range") return "range";
    if (operator === "include") return "include";
    if (operator === "like") return "like";

    if (operator === "eq") return "equal";
    if (operator === "between") return "range";
    if (operator === "in") return "include";

    return "equal";
};

const toStringList = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((item: unknown) => String(item)) : [];

const normalizeLoadedRule = (raw: unknown): AccessRule => {
    const rule = raw as LooseRecord;
    return {
        id: (rule.id as string) || makeId(),
        operator: normalizeOperator(rule.operator),
        value: rule.value as string,
        from: rule.from as string,
        to: rule.to as string,
        values: toStringList(rule.values),
        groups: toStringList(rule.groups),
        users: toStringList(rule.users),
    };
};

const normalizeLoadedField = (raw: unknown): AccessFieldRule => {
    const fieldItem = raw as LooseRecord;
    return {
        id: (fieldItem.id as string) || makeId(),
        title: (fieldItem.title as string) || "",
        field: (fieldItem.field as string) || "",
        rules: Array.isArray(fieldItem.rules)
            ? fieldItem.rules.map(normalizeLoadedRule)
            : [],
    };
};

export const normalizeLoadedConfig = (data: unknown): AccessConfig => {
    const source = data as LooseRecord | null | undefined;
    return {
        fullAccessGroups: toStringList(source?.fullAccessGroups),
        fullAccessUsers: toStringList(source?.fullAccessUsers),
        rules: Array.isArray(source?.rules)
            ? source.rules.map(normalizeLoadedField)
            : [],
    };
};

export const cloneAccessConfig = (data: AccessConfig): AccessConfig => {
    return normalizeLoadedConfig(JSON.parse(JSON.stringify(data)));
};

export const getInitialAccessConfig = (
    widgetConfig: { accessConfig?: unknown } | null | undefined,
): AccessConfig => {
    const storedConfig = widgetConfig?.accessConfig;

    if (!storedConfig) {
        return cloneAccessConfig(defaultAccessConfig);
    }

    return normalizeLoadedConfig(toPlainDeep<unknown>(storedConfig));
};

export const getConfigGroupIds = (config: AccessConfig): string[] => {
    const groupIds = [
        ...config.fullAccessGroups,
        ...config.rules.flatMap((field) =>
            field.rules.flatMap((rule) => rule.groups)
        ),
    ];

    return Array.from(new Set(groupIds)).sort();
};

export const getConfigUserIds = (config: AccessConfig): string[] => {
    const userIds = [
        ...config.fullAccessUsers,
        ...config.rules.flatMap((field) =>
            field.rules.flatMap((rule) => rule.users)
        ),
    ];

    return Array.from(new Set(userIds)).sort();
};

export const makeGroupKey = (ruleId: string, index: number): string => {
    return `${ruleId}_${index}`;
};

export const makeGlobalGroupKey = (index: number): string => {
    return `global_${index}`;
};

export const makeUserKey = (ruleId: string, index: number): string => {
    return `user_${ruleId}_${index}`;
};

export const makeGlobalUserKey = (index: number): string => {
    return `global_user_${index}`;
};

/** Builds a new rule (fresh id, no groups/users) from form values, or null when incomplete. */
export const buildRuleFromForm = (form: RuleFormValues): AccessRule | null => {
    if (form.operator === "equal") {
        if (!form.value.trim()) return null;

        return {
            id: makeId(),
            operator: "equal",
            value: form.value.trim(),
            groups: [],
            users: [],
        };
    }

    if (form.operator === "range") {
        if (!form.from.trim() || !form.to.trim()) return null;

        return {
            id: makeId(),
            operator: "range",
            from: form.from.trim(),
            to: form.to.trim(),
            groups: [],
            users: [],
        };
    }

    if (form.operator === "include") {
        const cleanValues = form.values.map((item) => item.trim()).filter(Boolean);

        if (cleanValues.length === 0) return null;

        return {
            id: makeId(),
            operator: "include",
            values: cleanValues,
            groups: [],
            users: [],
        };
    }

    if (form.operator === "like") {
        if (!form.value.trim()) return null;

        return {
            id: makeId(),
            operator: "like",
            value: form.value.trim(),
            groups: [],
            users: [],
        };
    }

    return null;
};
