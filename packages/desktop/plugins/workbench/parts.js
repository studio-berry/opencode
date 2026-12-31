// What the pages share: their frame, notices, loading and failure states, and the pickers for the
// scope and the project.

const ui = require("@opencode/ui");

const NOTE = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-faint", wrap: true });
const MUTED = Object.freeze({ size: 13, weight: "regular", lineHeight: 20, color: "text-muted", wrap: true });
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, color: "text-chrome", wrap: true });
const LABEL = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, color: "text-chrome", noWrap: true });
const PATH = Object.freeze({ size: 12, lineHeight: 16, color: "text-faint", mono: true, dir: "ltr", truncate: true, minW: 0, shrink: true });

function text(content, base, extra) {
    return ui.text(content, extra ? { ...base, ...extra } : base);
}

function page(key, sections) {
    return ui.col({ key, w: "full", gap: 32 }, sections.filter((section) => section != null));
}

function group(key, children, gap) {
    return ui.col({ key, w: "full", gap: gap == null ? 12 : gap }, children.filter((child) => child != null));
}

/**
 * A row of a list, found by settings search under `id`: its words, then its controls.
 * @param {{ id?: string, key?: string, title: string, badges?: any[], lines?: any[], mono?: boolean, controls?: any[] }} spec
 */
function row(spec) {
    const words = [
        ui.row({ gap: 6, align: "center", wrap: true, minW: 0 }, [
            text(spec.title, TITLE, spec.mono ? { mono: true, dir: "ltr" } : { dir: "auto" }),
            ...(spec.badges || []),
        ]),
        ...(spec.lines || []),
    ];
    return ui.row({ key: spec.id ? `setting-${spec.id}` : spec.key, w: "full", gap: 16, py: 16, align: "center" }, [
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, words),
        ui.row({ gap: 8, align: "center", shrink: false }, spec.controls || []),
    ]);
}

/** A row that only says something, such as an empty list. */
function quiet(id, words) {
    return ui.row({ key: `setting-${id}`, w: "full", py: 16 }, [text(words, MUTED)]);
}

/**
 * A notice with what to do about it.
 * @param {{ key: string, tone?: "warning" | "danger" | "info", text: string, actions?: any[] }} spec
 */
function notice(spec) {
    const tone = spec.tone || "warning";
    return ui.row({
        key: spec.key,
        role: tone === "danger" ? "alert" : "status",
        w: "full",
        px: 12,
        py: 10,
        gap: 8,
        radius: 6,
        align: "center",
        fill: `status-${tone}-bg`,
    }, [
        ui.icon(tone === "info" ? "info" : "warning", { size: 16, color: `status-${tone}`, shrink: false }),
        text(spec.text, MUTED, { color: "text-base", grow: 1, shrink: true, minW: 0 }),
        ...(spec.actions || []),
    ]);
}

function button(key, label, onPress, extra) {
    return ui.button({ key, text: label, size: "small", variant: "neutral", onPress, ...extra });
}

/** Whether two reads failed for the same reason, so one notice speaks for both. */
function same(a, b) {
    return a !== null && b !== null && a.tag === "failed" && b.tag === "failed" && a.failure.kind === b.failure.kind;
}

function create(env) {
    const { I18n, Server, App, System, projects } = env;
    const T = (key, args) => I18n.T(key, args);

    /** Whether the server's paths are this machine's, so the file manager can show them. */
    function reachable() {
        return Server.IsLocal() && App.Platform !== "web";
    }

    function failureText(failure) {
        switch (failure.kind) {
            case "offline":
                return T("failure.offline");
            case "outdated":
                return T("failure.outdated");
            case "folder":
                return T("failure.folder");
            default:
                return T("failure.load");
        }
    }

    const parts = {
        reachable,
        local: () => Server.IsLocal(),
        failureText,
        /** Why a change was not made. */
        refusal(failure) {
            if (failure.kind === "invalid" && failure.message) {
                return failure.message;
            }
            if (failure.kind === "missing") {
                return T("failure.missing");
            }
            return failure.kind === "invalid" || failure.kind === "conflict" || failure.kind === "failed"
                ? T("failure.save")
                : failureText(failure);
        },
        /** Says that a change was not made, away from any form. */
        complain(failure) {
            env.Toast.Error(T("failure.title"), parts.refusal(failure));
        },
        /** What stands in for a read's content, or null once it has some. A failed reload says so above it. */
        waiting(key, state, retry) {
            if (state.value !== undefined && state.tag !== "failed") {
                return null;
            }
            if (state.tag === "loading") {
                return ui.row({ key: `${key}-loading`, role: "status", label: T("common.loading"), w: "full", py: 24, center: true }, [
                    ui.loader({ size: 16 }),
                ]);
            }
            if (state.tag === "failed") {
                return notice({
                    key: `${key}-failed`,
                    tone: state.failure.kind === "outdated" ? "info" : "warning",
                    text: failureText(state.failure),
                    actions: [button(`${key}-retry`, T("common.retry"), retry)],
                });
            }
            return null;
        },
        reveal(key, path) {
            if (!path || !reachable()) {
                return null;
            }
            const name = App.Platform === "macos"
                ? "session.header.reveal.finder"
                : App.Platform === "windows" ? "session.header.reveal.fileExplorer" : "session.header.reveal.containingFolder";
            return ui.iconButton({
                key,
                icon: "folder",
                variant: "ghost-muted",
                size: "small",
                label: T(name),
                help: T(name),
                onPress: () => System.Reveal(path),
            });
        },
        /** Global or this project. */
        scope(id, value, onChange) {
            return ui.row({ key: `setting-${id}`, w: "full", gap: 12, align: "center", wrap: true }, [
                ui.segmented({
                    key: `${id}-control`,
                    label: T("scope.label"),
                    value,
                    showLabels: true,
                    shrink: false,
                    items: [
                        { id: "global", label: T("scope.global"), key: `${id}-global` },
                        { id: "project", label: T("scope.project"), key: `${id}-project` },
                    ],
                    onChange: (event) => {
                        if ((event.value === "global" || event.value === "project") && event.value !== value) {
                            onChange(event.value);
                        }
                    },
                }),
                value === "project" ? parts.projectName(id) : null,
            ].filter((item) => item != null));
        },
        /** The project being edited: a picker when there are several, else its name. */
        projectName(id) {
            const now = projects.current();
            if (now.tag !== "ready") {
                return null;
            }
            if (now.all.length === 1) {
                return text(now.project.name, LABEL, { dir: "auto", truncate: true, shrink: true, minW: 0 });
            }
            return ui.select({
                key: `${id}-project-picker`,
                label: T("project.pick"),
                value: now.project.id,
                options: now.all.map((project) => ({ value: project.id, label: project.name })),
                onChange: (event) => projects.pick(event.value),
            });
        },
        /** What a part that needs a project shows without one, or null with one. */
        needsProject(key, words) {
            const now = projects.current();
            if (now.tag === "ready") {
                return null;
            }
            if (now.tag === "none") {
                return ui.settingsList({ key: `${key}-no-project` }, [
                    ui.col({ key: `${key}-no-project-words`, w: "full", py: 16, gap: 4 }, [
                        text(T("project.none"), TITLE),
                        text(words, MUTED),
                    ]),
                ]);
            }
            return parts.waiting(`${key}-project`, now, () => projects.reload());
        },
        /** A labelled field of a dialog. */
        field(label, node, note) {
            return ui.col({ w: "full", gap: 6 }, [
                text(label, LABEL),
                node,
                note == null ? null : typeof note === "string" ? text(note, NOTE) : note,
            ].filter((item) => item != null));
        },
        footer(key, start, end) {
            return ui.row({ key, w: "full", gap: 8, px: 16, pb: 16, pt: 8, align: "center", shrink: false }, [
                ...start,
                ui.spacer(),
                ...end,
            ]);
        },
    };
    return parts;
}

module.exports = { create, page, group, row, quiet, notice, button, text, same, NOTE, MUTED, TITLE, LABEL, PATH };
