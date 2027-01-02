// The Publishing page: the GitHub account, publishing new projects, and one project's private
// repository. It draws from the server's `opencode.publishing` RPC (`packages/schema/src/publishing.ts`).

const ui = require("@opencode/ui");
const rpc = require("./rpc.js");
const format = require("./format.js");
const kit = require("./parts.js");

const RPC = "opencode.publishing";
const CHANGED = `rpc.${RPC}.changed`;
// How long these may take, in seconds: a check reads the whole history, and an upload answers within a minute.
const SLOW = Object.freeze({ check: 180, publish: 180, push: 180, account: 30, project: 30, saveSync: 30 });
const INSTALL = "https://cli.github.com";
// Results that say where things stand rather than that something went wrong.
const CALM = Object.freeze(["done", "no_commits", "no_branch"]);

function create(env) {
    const { I18n, Server, System, Toast, projects, parts, rev } = env;
    const T = (key, args) => I18n.T(key, args);
    const fire = () => rev.Fire();
    const name = env.editors.publishingName;
    const calls = env.calls.service(RPC, SLOW);
    const account = rpc.resource((where) => calls.read("account", {}, where), fire);
    const project = rpc.resource((where) => calls.read("project", {}, where), fire);
    const check = rpc.resource((where) => calls.read("check", {}, where), fire);

    // The change being made: "account", "new", "upload", "sync", "disconnect", or null.
    let busy = null;
    // The check the person agreed to upload despite its findings, by fingerprint.
    let agreed = null;
    let owner = null;
    // The project the name field was filled in for.
    let named = null;

    Server.OnEvent(CHANGED).Connect(() => project.refresh(projects.where()));

    /** Makes one change at a time and shows the state it returns. */
    async function change(kind, resource, method, input, where) {
        if (busy !== null) {
            return null;
        }
        busy = kind;
        fire();
        const answer = await calls.write(method, input, where);
        busy = null;
        if (answer.ok) {
            resource.put(where, answer.value);
        }
        fire();
        return answer;
    }

    async function set(kind, resource, method, input, where) {
        const answer = await change(kind, resource, method, input, where);
        if (answer !== null && !answer.ok) {
            parts.complain(answer.failure);
        }
    }

    async function upload(method, input, where) {
        const answer = await change("upload", project, method, input, where);
        if (answer === null) {
            return;
        }
        if (answer.ok) {
            check.clear();
            agreed = null;
            if (answer.value.last && answer.value.last.result === "done" && !answer.value.working) {
                Toast.Success(T("publishing.result.done"));
            }
            fire();
            return;
        }
        if (answer.failure.kind === "conflict") {
            // The project moved on, so the person sees what would go now.
            Toast.Error(T("failure.title"), T("publishing.moved"));
            await check.reload(where);
            return;
        }
        parts.complain(answer.failure);
    }

    function link(key, label, url) {
        return kit.button(key, label, () => System.OpenExternal(url), { icon: "arrow-up-right" });
    }

    function accountSection(where) {
        const state = account.read(where);
        const value = state.value;
        const waiting = parts.waiting("workbench-publishing-account", state, () => account.reload(where));
        if (value === undefined) {
            return waiting;
        }
        const signedIn = value.state === "signed_in";
        const auto = value.newProjects;
        const refresh = kit.button("workbench-publishing-account-refresh", T("refresh"), () =>
            set("account", account, "account", { refresh: true }, where), { loading: busy === "account", disabled: busy !== null });
        // The one that is set stays in the list while the account cannot be read.
        const owners = value.owners.map((item) => item.login);
        const listed = auto && !owners.includes(auto.owner) ? [...owners, auto.owner] : owners;
        return kit.group("workbench-publishing-account-section", [
            waiting,
            ui.settingsList({ key: "workbench-publishing-account-list" }, [
                kit.row({
                    id: "workbench-publishing-account",
                    title: T("publishing.account"),
                    lines: [
                        kit.text(T(`publishing.account.${value.state}`, { login: value.login || "" }), kit.MUTED),
                        value.state === "signed_out" ? kit.text(value.command, kit.PATH, { color: "text-base" }) : null,
                    ].filter((node) => node != null),
                    controls: [
                        value.state === "missing" ? link("workbench-publishing-install", T("publishing.install"), INSTALL) : null,
                        value.state === "signed_out" ? kit.button("workbench-publishing-copy", T("publishing.copyCommand"), () => {
                            System.CopyText(value.command);
                            Toast.Success(T("common.copied"));
                        }, { icon: "copy" }) : null,
                        refresh,
                    ].filter((node) => node != null),
                }),
                kit.row({
                    id: "workbench-publishing-new",
                    title: T("publishing.new"),
                    lines: [kit.text(T("publishing.newAbout"), kit.MUTED)],
                    controls: [
                        auto && listed.length > 1 ? ui.select({
                            key: "workbench-publishing-new-owner",
                            label: T("publishing.owner"),
                            value: auto.owner,
                            options: listed.map((login) => ({ value: login, label: login })),
                            disabled: busy !== null || !signedIn,
                            onChange: (event) => set("new", account, "saveNewProjects", { owner: event.value }, where),
                        }) : null,
                        ui.switch({
                            key: "workbench-publishing-new-switch",
                            label: T("publishing.new"),
                            checked: auto !== undefined,
                            disabled: busy !== null || (!signedIn && auto === undefined),
                            onChange: (event) =>
                                set("new", account, "saveNewProjects", event.checked === true ? { owner: value.login } : {}, where),
                        }),
                    ].filter((node) => node != null),
                }),
            ]),
        ]);
    }

    /** How the last upload ended, unless it only repeats that all is well. */
    function lastNotice(value) {
        const last = value.last;
        if (value.working) {
            return kit.notice({ key: "workbench-publishing-working", tone: "info", text: T("publishing.working") });
        }
        const unfinished = value.publication !== undefined && !value.publication.uploaded;
        if (!last || last.result === "done") {
            return unfinished
                ? kit.notice({ key: "workbench-publishing-unfinished", text: T("publishing.unfinished", { name: value.repository.name }) })
                : null;
        }
        const words = [T(`publishing.result.${last.result}`)];
        if (last.action === "new" && !unfinished) {
            words.unshift(T("publishing.notNew"));
        }
        if (unfinished) {
            words.push(T("publishing.unfinished", { name: value.repository.name }));
        }
        return kit.notice({
            key: "workbench-publishing-last",
            tone: CALM.includes(last.result) ? "info" : "warning",
            text: words.join(" "),
        });
    }

    function distance(repository) {
        if (repository.ahead === undefined) {
            return null;
        }
        const words = [
            repository.ahead > 0 ? T("publishing.ahead", { count: repository.ahead }) : null,
            repository.behind > 0 ? T("publishing.behind", { count: repository.behind }) : null,
        ].filter((item) => item !== null);
        return words.length === 0 ? T("publishing.level") : words.join(" ");
    }

    function repositoryRows(value, where) {
        const { repository, publication } = value;
        const kept = publication !== undefined && publication.uploaded;
        const apart = distance(repository);
        const isPublic = repository.visibility === "public";
        const syncing = kept && publication.sync;
        return [
            kit.row({
                id: "workbench-publishing-repository",
                title: `${repository.owner}/${repository.name}`,
                badges: repository.visibility === undefined ? [] : [
                    ui.badge({
                        key: "workbench-publishing-visibility",
                        text: T(`publishing.${repository.visibility}`),
                        icon: isPublic ? "globe" : "lock",
                    }),
                ],
                lines: apart === null ? [] : [kit.text(apart, kit.MUTED)],
                controls: [link("workbench-publishing-open", T("common.open"), repository.url)],
            }),
            publication !== undefined && !kept ? null : kit.row({
                id: "workbench-publishing-sync",
                title: T("publishing.sync"),
                lines: [kit.text(T(isPublic ? "publishing.syncPublic" : "publishing.syncAbout"), kit.MUTED)],
                controls: [ui.switch({
                    key: "workbench-publishing-sync-switch",
                    label: T("publishing.sync"),
                    checked: syncing,
                    disabled: busy !== null || (isPublic && !syncing),
                    onChange: (event) => set("sync", project, "saveSync", { enabled: event.checked === true }, where),
                })],
            }),
            publication === undefined ? null : kit.row({
                id: "workbench-publishing-disconnect",
                title: T("common.disconnect"),
                lines: [kit.text(T("publishing.disconnectAbout"), kit.MUTED)],
                controls: [kit.button("workbench-publishing-disconnect-button", T("common.disconnect"), () =>
                    set("disconnect", project, "disconnect", {}, where), { loading: busy === "disconnect", disabled: busy !== null })],
            }),
        ].filter((node) => node != null);
    }

    function findings(value) {
        const file = (item, index, note) => kit.row({
            key: `workbench-publishing-finding-${index}`,
            title: item.path,
            mono: true,
            lines: [kit.text(item.current ? note : `${note} ${T("publishing.past")}`, kit.MUTED)],
        });
        const rows = [
            ...value.large.map((item, index) =>
                file(item, `large-${index}`, T("publishing.large", { size: format.bytes(I18n, item.bytes) }))),
            ...value.secrets.map((item, index) => file(item, `secret-${index}`, T(`publishing.secret.${item.kind}`))),
        ];
        return rows.length === 0 ? null : kit.group("workbench-publishing-findings", [
            ui.settingsList({ key: "workbench-publishing-findings-list", title: T("publishing.findings") }, rows),
            value.more > 0 ? kit.text(T("publishing.more", { count: value.more }), kit.NOTE) : null,
        ], 8);
    }

    function publishForm(value, checked, ready, where) {
        const signedIn = account.read(where).value;
        if (signedIn === undefined || signedIn.state !== "signed_in") {
            return kit.text(T("publishing.signInFirst"), kit.MUTED);
        }
        const unfinished = value.publication !== undefined && !value.publication.uploaded;
        const key = `${rpc.keyOf(where)}|${unfinished ? value.repository.name : ""}`;
        if (named !== key) {
            named = key;
            owner = unfinished ? value.repository.owner : signedIn.login;
            const first = unfinished ? value.repository.name : value.suggestedName;
            // A render only reads, so the field is filled right after it.
            task.delay(0, () => name.SetText(first));
        }
        const chosen = signedIn.owners.some((item) => item.login === owner) ? owner : signedIn.login;
        const wanted = name.Text().trim();
        const send = () => {
            if (ready && wanted !== "" && busy === null) {
                upload("publish", { owner: chosen, name: wanted, fingerprint: checked.fingerprint, acknowledged: agreed === checked.fingerprint }, where);
            }
        };
        return kit.group("workbench-publishing-form", [
            ui.row({ key: "workbench-publishing-form-fields", w: "full", gap: 12, align: "end", wrap: true }, [
                parts.field(T("publishing.owner"), ui.select({
                    key: "workbench-publishing-owner",
                    label: T("publishing.owner"),
                    value: chosen,
                    options: signedIn.owners.map((item) => ({ value: item.login, label: item.login })),
                    disabled: busy !== null,
                    onChange: (event) => {
                        owner = event.value;
                        fire();
                    },
                })),
                parts.field(T("publishing.name"), ui.field({
                    key: "workbench-publishing-name",
                    editor: name,
                    label: T("publishing.name"),
                    dir: "ltr",
                    w: "full",
                    readOnly: busy !== null,
                    onSubmit: send,
                })),
            ]),
            ui.row({ key: "workbench-publishing-form-send", w: "full", gap: 12, align: "center" }, [
                kit.text(T("publishing.privateNote"), kit.NOTE, { grow: 1, shrink: true, minW: 0 }),
                kit.button("workbench-publishing-send", T("publishing.publish"), send, {
                    variant: "contrast",
                    loading: busy === "upload",
                    disabled: !ready || wanted === "" || busy !== null || value.working,
                }),
            ]),
        ]);
    }

    /** What an upload would send, asked for by the person, and then the upload itself. */
    function uploadSection(value, where) {
        const state = check.peek(rpc.keyOf(where));
        const checking = state !== null && state.tag === "loading";
        const kept = value.publication !== undefined && value.publication.uploaded;
        // A copy of someone else's repository is left alone; it can only be kept up to date, above.
        if (value.state === "github" && value.publication === undefined) {
            return null;
        }
        const ask = ui.settingsList({ key: "workbench-publishing-check-list" }, [
            kit.row({
                id: "workbench-publishing-check",
                title: T(kept ? "publishing.checkNew" : "publishing.check"),
                lines: [kit.text(T("publishing.checkAbout"), kit.MUTED)],
                controls: [kit.button("workbench-publishing-check-button", T("publishing.checkNow"), () => check.reload(where), {
                    loading: checking,
                    disabled: checking || busy !== null || value.working,
                })],
            }),
        ]);
        const failed = state !== null && state.tag === "failed" ? kit.notice({
            key: "workbench-publishing-check-failed",
            text: parts.refusal(state.failure),
        }) : null;
        const checked = state !== null && state.tag === "ready" ? state.value : undefined;
        if (checked === undefined) {
            return kit.group("workbench-publishing-upload", [ask, failed]);
        }
        const blocked = checked.large.length > 0;
        const doubtful = checked.secrets.length > 0 || !checked.complete;
        const ready = !blocked && checked.commits > 0 && (!doubtful || agreed === checked.fingerprint);
        const totals = checked.commits === 0 ? T("publishing.nothing") : [
            T("publishing.commits", { count: checked.commits }),
            T("publishing.files", { count: checked.files }),
            format.bytes(I18n, checked.bytes),
        ].join(" · ");
        return kit.group("workbench-publishing-upload", [
            ask,
            kit.text(totals, kit.LABEL, { key: "workbench-publishing-totals" }),
            blocked ? kit.notice({ key: "workbench-publishing-blocked", text: T("publishing.result.large") }) : null,
            checked.complete ? null : kit.notice({ key: "workbench-publishing-incomplete", text: T("publishing.result.unchecked") }),
            findings(checked),
            doubtful && !blocked ? ui.checkbox({
                key: "workbench-publishing-agree",
                text: T("publishing.agree"),
                checked: agreed === checked.fingerprint,
                disabled: busy !== null,
                onChange: (event) => {
                    agreed = event.checked === true ? checked.fingerprint : null;
                    fire();
                },
            }) : null,
            checked.commits === 0 || blocked ? null : kept
                ? ui.row({ key: "workbench-publishing-push-row", w: "full" }, [
                    kit.button("workbench-publishing-push", T("publishing.upload"), () =>
                        upload("push", { fingerprint: checked.fingerprint, acknowledged: agreed === checked.fingerprint }, where), {
                        variant: "contrast",
                        loading: busy === "upload",
                        disabled: !ready || busy !== null || value.working,
                    }),
                ])
                : publishForm(value, checked, ready, where),
        ]);
    }

    function projectSection() {
        const missing = parts.needsProject("workbench-publishing", T("publishing.needsProject"));
        if (missing !== null) {
            return missing;
        }
        const where = projects.where();
        const state = project.read(where);
        const value = state.value;
        const publishable = value !== undefined && ["no_remote", "other", "github"].includes(value.state);
        return kit.group("workbench-publishing-project-section", [
            ui.row({ key: "setting-workbench-publishing-project", w: "full", gap: 8, align: "center" }, [parts.projectName("workbench-publishing")]),
            parts.waiting("workbench-publishing-project", state, () => project.reload(where)),
            value === undefined ? null : lastNotice(value),
            value === undefined ? null : ui.settingsList({ key: "workbench-publishing-project-list" }, value.repository !== undefined && publishable
                ? repositoryRows(value, where)
                : [kit.quiet("workbench-publishing-repository", T(`publishing.state.${value.state}`))]),
            publishable ? uploadSection(value, where) : null,
        ]);
    }

    return {
        render() {
            return kit.page("workbench-publishing-page", [accountSection(projects.everywhere()), projectSection()]);
        },
        refresh() {
            account.refresh(projects.everywhere());
            project.refresh(projects.where());
        },
        clear() {
            account.clear();
            project.clear();
            check.clear();
            agreed = null;
            named = null;
        },
    };
}

module.exports = { create };
