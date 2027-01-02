// The data folder's part of the This computer page: where it is, moving it to another folder, and
// deleting what a move left behind. It draws from the server's `opencode.relocation` RPC
// (`packages/schema/src/relocation.ts`). The server moves the folder as it starts, so a move ends by
// stopping it: Desktop starts its own server again when it finds it gone.

const ui = require("@opencode/ui");
const rpc = require("./rpc.js");
const format = require("./format.js");
const kit = require("./parts.js");

const RPC = "opencode.relocation";
// The name of the folder made for the data in the one the person picks.
const FOLDER = "opencode";
// In seconds: both add up every file of the folder, and deleting one takes as long as it takes.
const SLOW = Object.freeze({ status: 30, plan: 120, schedule: 120, cancel: 30, deleteOld: 600 });
const STOP_TIMEOUT = 30;
// While the server is away: asked again this often, in seconds, for up to half an hour.
const POLL = 3;
const POLLS = 600;
const WARNINGS = Object.freeze({ network: "relocation.warning.network", removable: "relocation.warning.removable" });
const DECIDED = Object.freeze({ link: "relocation.decided.link", environment: "relocation.decided.environment" });

/** The folder to move to for a picked one, which is rarely empty itself. */
function inside(picked) {
    const separator = picked.includes("\\") ? "\\" : "/";
    const parts = picked.split(/[\\/]+/).filter((part) => part !== "");
    if (parts[parts.length - 1] === FOLDER) {
        return picked;
    }
    return /[\\/]$/.test(picked) ? `${picked}${FOLDER}` : `${picked}${separator}${FOLDER}`;
}

function create(env) {
    const { I18n, Dialog, Process, Server, Workspace, parts, projects, rev } = env;
    const T = (key, args) => I18n.T(key, args);
    const calls = env.calls.service(RPC, SLOW);
    const status = rpc.resource((where) => calls.read("status", {}, where), () => rev.Fire());
    const size = (value) => format.bytes(I18n, value);

    /** @type {null | "checking" | "changing" | "restarting"} what is under way, one thing at a time */
    let busy = null;

    /** Runs one thing, with the buttons off meanwhile. */
    async function during(kind, work) {
        if (busy !== null) {
            return;
        }
        busy = kind;
        rev.Fire();
        try {
            await work();
        } finally {
            busy = null;
            rev.Fire();
        }
    }

    /** Makes a change and shows the state it leaves. Resolves with whether it was made. */
    async function change(method, input, where) {
        const answer = await calls.write(method, input, where);
        if (answer.ok === true) {
            status.put(where, answer.value);
            return true;
        }
        parts.complain(answer.failure);
        await status.reload(where);
        return false;
    }

    /** Stops the app's server, which the app then starts again. Without that, the move waits for the next start. */
    async function restart(where) {
        busy = "restarting";
        rev.Fire();
        // The desktop host resolves the bare name to the bundled CLI and its own service.
        const out = await Process.RunAsync({ program: "opencode", args: ["service", "stop"], timeout: STOP_TIMEOUT });
        if (!out.ok) {
            env.Toast.Info(T("relocation.later"));
            return;
        }
        // A copy can take minutes, in which the server cannot be reached.
        let state = await status.reload(where);
        for (let asked = 0; asked < POLLS && state !== null && state.tag === "failed" && state.failure.kind === "offline"; asked++) {
            await task.wait(POLL);
            state = await status.reload(where);
        }
    }

    async function move(target, where) {
        await during("checking", async () => {
            const answer = await calls.read("plan", { target }, where);
            if (answer.ok !== true) {
                parts.complain(answer.failure);
                return;
            }
            const plan = answer.value;
            if (plan.refusals.length > 0) {
                const lacking = plan.refusals.some((item) => item.code === "space") && plan.free !== undefined;
                env.Toast.Error(
                    T("relocation.refused"),
                    lacking ? T("relocation.space", { size: size(plan.bytes), free: size(plan.free) }) : plan.refusals[0].message
                );
                return;
            }
            const sure = await Dialog.ConfirmAsync({
                title: T("relocation.confirm.title"),
                body: [
                    T("relocation.confirm.body", { size: size(plan.bytes), path: plan.target }),
                    ...plan.warnings.filter((name) => WARNINGS[name]).map((name) => T(WARNINGS[name])),
                    T("relocation.confirm.restart"),
                    T("relocation.confirm.kept"),
                ].join("\n\n"),
                confirmLabel: T("relocation.confirm.action"),
                cancelLabel: T("common.cancel"),
            });
            if (sure && (await change("schedule", { target: plan.target }, where))) {
                await restart(where);
            }
        });
    }

    async function pick(where) {
        const picked = await Workspace.PickDirectoryAsync({ title: T("relocation.pick") });
        if (picked) {
            await move(inside(picked), where);
        }
    }

    async function restartNow(where) {
        const sure = await Dialog.ConfirmAsync({
            title: T("relocation.restart"),
            body: T("relocation.confirm.restart"),
            confirmLabel: T("relocation.restart"),
            cancelLabel: T("common.cancel"),
        });
        if (sure) {
            await during("restarting", () => restart(where));
        }
    }

    async function deleteOld(old, where) {
        const sure = await Dialog.ConfirmAsync({
            title: T("relocation.old.title"),
            body: T("relocation.old.body", { size: size(old.bytes), path: old.path }),
            confirmLabel: T("relocation.old.delete"),
            cancelLabel: T("common.cancel"),
            destructive: true,
        });
        if (sure) {
            await during("changing", () => change("deleteOld", { path: old.path }, where));
        }
    }

    /** What the last move came to, or null when there is nothing to say. */
    function outcome(value, where) {
        if (busy === "restarting") {
            return kit.notice({ key: "workbench-relocation-moving", tone: "info", text: T("relocation.moving") });
        }
        if (value.state === "scheduled") {
            const words = T("relocation.scheduled", { path: value.target || "" });
            return kit.notice({
                key: "workbench-relocation-scheduled",
                tone: value.reason ? "warning" : "info",
                text: value.reason ? `${words} ${value.reason}` : words,
                actions: [
                    kit.button("workbench-relocation-cancel", T("common.cancel"), () =>
                        during("changing", () => change("cancel", {}, where)), { variant: "ghost-muted", disabled: busy !== null }),
                    parts.reachable() ? kit.button("workbench-relocation-restart", T("relocation.restart"), () => restartNow(where), { disabled: busy !== null }) : null,
                ].filter((node) => node != null),
            });
        }
        if (value.state === "failed") {
            return kit.notice({
                key: "workbench-relocation-failed",
                text: value.reason ? `${T("relocation.failed")} ${value.reason}` : T("relocation.failed"),
            });
        }
        return null;
    }

    function rows(value, where) {
        // The folder picker and the server to restart are this computer's.
        const movable = parts.reachable() && value.state !== "scheduled";
        return ui.settingsList({ key: "workbench-relocation-list", title: T("relocation.title") }, [
            kit.row({
                id: "workbench-relocation",
                title: T("relocation.folder"),
                lines: [
                    kit.text(T(DECIDED[value.decided] || "relocation.about"), kit.MUTED),
                    kit.text(value.current, kit.PATH),
                ],
                controls: [
                    movable && value.decided === "moved" ? kit.button("workbench-relocation-back", T("relocation.back"), () => move(value.usual, where), {
                        variant: "ghost-muted",
                        disabled: busy !== null,
                    }) : null,
                    movable ? kit.button("workbench-relocation-move", T("relocation.move"), () => pick(where), {
                        disabled: busy !== null,
                        loading: busy === "checking",
                    }) : null,
                ].filter((node) => node != null),
            }),
            ...value.old.map((old, index) => kit.row({
                key: `workbench-relocation-old-${index}`,
                title: T("relocation.old"),
                lines: [
                    kit.text(T("relocation.old.about"), kit.MUTED),
                    kit.text(old.path, kit.PATH),
                ],
                controls: [
                    kit.text(size(old.bytes), kit.MUTED, { color: "text-base", tabular: true, noWrap: true, wrap: false }),
                    parts.reveal(`workbench-relocation-old-${index}-reveal`, old.path),
                    kit.button(`workbench-relocation-old-${index}-delete`, T("relocation.old.delete"), () => deleteOld(old, where), {
                        variant: "ghost-muted",
                        disabled: busy !== null,
                    }),
                ].filter((node) => node != null),
            })),
        ]);
    }

    return {
        /** The section, or null for a server from before it: the rest of the page says nothing is wrong. */
        render() {
            const where = projects.everywhere();
            const state = status.read(where);
            if (state.tag === "failed" && state.failure.kind === "outdated") {
                return null;
            }
            // The server is away on purpose while it moves the folder.
            const away = busy === "restarting";
            return kit.group("workbench-relocation-section", [
                away ? null : parts.waiting("workbench-relocation", state, () => status.reload(where)),
                state.value === undefined ? null : outcome(state.value, where),
                state.value === undefined ? null : rows(state.value, where),
            ]);
        },
        refresh() {
            status.refresh(projects.everywhere());
        },
        clear() {
            status.clear();
        },
    };
}

module.exports = { create, inside };
