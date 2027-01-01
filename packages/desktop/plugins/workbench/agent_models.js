// The models one project gives each type of agent. An agent without its own runs on the model of
// the chat that sends it.

const ui = require("@opencode/ui");
const kit = require("./parts.js");

// Stands for "the orchestrator sets it" in a select, where no effort can have this id.
const PER_TASK = "";

const ABOUT = Object.freeze({
    build: "agents.about.build",
    plan: "agents.about.plan",
    loop: "agents.about.loop",
    "loop-critic": "agents.about.loopCritic",
    general: "agents.about.general",
    explore: "agents.about.explore",
    research: "agents.about.research",
    reader: "agents.about.reader",
    writer: "agents.about.writer",
    critic: "agents.about.critic",
    reviewer: "agents.about.reviewer",
});

/**
 * @param {any} env
 * @param {{ nameOf: (ref: string, list: any[]) => string, effortsOf: (ref: string, kept: string | undefined, list: any[]) => string[], choose: (title: string, current: string | undefined, list: any[]) => Promise<string | undefined> }} models
 */
function create(env, models) {
    const T = (key, args) => env.I18n.T(key, args);

    function row(agent, value, list, saving, save) {
        const own = (value.own.agents || {})[agent.id];
        const id = `workbench-agent-${agent.id}`;
        // The name its threads carry in chats.
        const name = agent.id === "build" ? T("rune.thread.work") : agent.name;
        const inherited = agent.inherited ? models.nameOf(agent.inherited.model, list) : T("agents.same");
        const efforts = own ? models.effortsOf(own.model, own.effort, list) : [];
        const put = (next) => {
            const { [agent.id]: _, ...others } = value.own.agents || {};
            const agents = next === null ? others : { ...others, [agent.id]: next };
            const { agents: __, ...rest } = value.own;
            return save(Object.keys(agents).length === 0 ? rest : { ...rest, agents });
        };
        const pick = async () => {
            const model = await models.choose(T("agents.pick", { name }), own ? own.model : undefined, list);
            if (model === undefined) {
                return;
            }
            const keeps = own !== undefined && own.effort !== undefined && models.effortsOf(model, undefined, list).includes(own.effort);
            await put(keeps ? { model, effort: own.effort } : { model });
        };
        const about = ABOUT[agent.id];

        return kit.row({
            id,
            title: name,
            lines: [
                about ? kit.text(T(about), kit.MUTED, { wrap: true, truncate: false }) : null,
                own !== undefined && agent.unavailable
                    ? kit.text(T("agents.unavailable", { model: models.nameOf(own.model, list), inherited }), kit.MUTED, { color: "status-warning", wrap: true, truncate: false })
                    : null,
            ].filter((node) => node !== null),
            controls: [
                own === undefined ? null : ui.button({
                    key: `${id}-reset`,
                    text: T("common.reset"),
                    size: "small",
                    variant: "ghost-muted",
                    label: T("defaults.reset", { name }),
                    disabled: saving,
                    onPress: () => put(null),
                }),
                efforts.length === 0 ? null : ui.select({
                    key: `${id}-effort`,
                    label: T("agents.effort", { name }),
                    value: own.effort || PER_TASK,
                    options: [{ value: PER_TASK, label: T("agents.effortByTask") }, ...efforts.map((effort) => ({ value: effort, label: effort }))],
                    disabled: saving,
                    onChange: (event) => put(event.value === PER_TASK ? { model: own.model } : { model: own.model, effort: event.value }),
                }),
                ui.button({
                    key: `${id}-pick`,
                    text: own ? models.nameOf(own.model, list) : inherited,
                    size: "small",
                    variant: "neutral",
                    label: T("agents.pick", { name }),
                    disabled: saving || list.length === 0,
                    onPress: pick,
                }),
            ].filter((node) => node !== null),
        });
    }

    return {
        /**
         * @param {any} value what `defaults` answered
         * @param {any[]} list the models of the project
         * @param {(own: any) => Promise<void>} save sends the project's whole choice
         */
        render(value, list, saving, save) {
            // A server from before this setting names no agents.
            const agents = value.agents || [];
            return agents.length === 0 ? null : kit.group("workbench-agents-section", [
                ui.settingsList(
                    { key: "setting-workbench-agents", title: T("agents.title") },
                    agents.map((agent) => row(agent, value, list, saving, save))
                ),
                kit.text(T("agents.note"), kit.NOTE),
            ]);
        },
    };
}

module.exports = { create };
