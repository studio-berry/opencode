// The pages, in the order the settings list them. To add one, write its module, add it to `list`,
// and name any text field it needs at the end of `EDITORS`.
//
// A page's module exports `create(env)`, called when a page is first drawn, and returns:
//   render()              the page
//   refresh()             asks the server again for what the page read before
//   clear()               forgets what it read
//   forget(where)?        drops what was written for a removed project
//   renderDialog()?       the page's dialog, with `dismissed()` for when Esc closes it

// More words settings search matches, never shown.
const KEYWORDS = Object.freeze({
    instructions: "agents.md rules prompt custom memory tokens",
    nesting: "subagent sub-agent nesting depth levels off cost",
    skills: "skill guide add edit remove restore undo refresh folder",
    environment: "env variable secret key token password value",
    databases: "literature papers search openalex crossref semantic scholar europe pmc pubmed clinical trials doi global project",
    templates: "paper template latex tex zip main file rename",
    project: "default model effort agent inherit reset",
    removal: "delete project chats remove",
    publishing: "github git repository private upload push sync backup publish gh",
    overleaf: "latex tex paper sync git token conflict pull push collaborate",
    relocation: "move data folder another disk drive location old copy",
    computer: "hardware processor cpu cores memory ram graphics gpu system",
    fits: "local model size vram estimate",
    storage: "disk space free folder data cache config state",
});

// Text fields, made in this order at setup so they stay the same fields across hot reloads: add new
// ones at the end.
const EDITORS = Object.freeze([
    "instructions",
    "skillName",
    "skillDescription",
    "skillBody",
    "variableName",
    "variableValue",
    "publishingName",
    "overleafToken",
    "overleafFolder",
    "overleafUrl",
]);

/** What settings search finds for the row with this id. */
function entry(id, title, description, keywords) {
    return { id, title, keywords, ...(description === null ? {} : { description }) };
}

/** @param {(key: string) => string} T */
function list(T) {
    return [
        {
            id: "instructions",
            load: () => require("./instructions.js"),
            icon: "file-document",
            title: T("page.instructions"),
            description: T("page.instructions.about"),
            editors: ["instructions"],
            entries: [
                entry("workbench-instructions-text", T("page.instructions"), T("page.instructions.about"), KEYWORDS.instructions),
                entry("workbench-nesting", T("nesting.title"), T("nesting.description"), KEYWORDS.nesting),
            ],
        },
        {
            id: "skills",
            load: () => require("./skills.js"),
            icon: "graduation-cap",
            title: T("page.skills"),
            description: T("page.skills.about"),
            editors: [],
            entries: [
                entry("workbench-skills-actions", T("skills.add"), T("page.skills.about"), KEYWORDS.skills),
                entry("workbench-skills-personal", T("skills.source.personal"), null, KEYWORDS.skills),
                entry("workbench-skills-project", T("skills.source.project"), null, KEYWORDS.skills),
                entry("workbench-skills-builtin", T("skills.source.builtin"), null, KEYWORDS.skills),
                entry("workbench-skills-shared", T("skills.source.shared"), null, KEYWORDS.skills),
                entry("workbench-skills-removed", T("skills.recent"), null, KEYWORDS.skills),
            ],
            dialog: { id: "skill", title: T("skills.new"), size: "large", editors: ["skillName", "skillDescription", "skillBody"] },
        },
        {
            id: "environment",
            load: () => require("./environment.js"),
            icon: "code-slash",
            title: T("page.environment"),
            description: T("page.environment.about"),
            editors: [],
            entries: [
                entry("workbench-variables-global-add", T("variables.global"), T("variables.globalAbout"), KEYWORDS.environment),
                entry("workbench-variables-project-add", T("variables.project"), T("variables.projectAbout"), KEYWORDS.environment),
            ],
            dialog: { id: "variable", title: T("variables.add"), size: "normal", editors: ["variableName", "variableValue"] },
        },
        {
            id: "research",
            load: () => require("./research.js"),
            icon: "flask",
            title: T("page.research"),
            description: T("page.research.about"),
            editors: [],
            entries: [
                entry("workbench-databases", T("databases.title"), T("databases.about"), KEYWORDS.databases),
                entry("workbench-database-openalex", "OpenAlex", T("databases.openalex"), KEYWORDS.databases),
                entry("workbench-database-crossref", "Crossref", T("databases.crossref"), KEYWORDS.databases),
                entry("workbench-database-semanticscholar", "Semantic Scholar", T("databases.semanticscholar"), KEYWORDS.databases),
                entry("workbench-database-europepmc", "Europe PMC", T("databases.europepmc"), KEYWORDS.databases),
                entry("workbench-database-clinicaltrials", "ClinicalTrials.gov", T("databases.clinicaltrials"), KEYWORDS.databases),
                entry("workbench-template-add", T("templates.title"), T("templates.about"), KEYWORDS.templates),
            ],
        },
        {
            id: "project",
            load: () => require("./project_page.js"),
            icon: "folder",
            title: T("page.project"),
            description: T("page.project.about"),
            editors: [],
            entries: [
                entry("workbench-default-model", T("model.tooltip.model"), T("page.project.about"), KEYWORDS.project),
                entry("workbench-default-effort", T("model.presets.effort"), T("page.project.about"), KEYWORDS.project),
                entry("workbench-default-agent", T("defaults.agent"), T("page.project.about"), KEYWORDS.project),
                entry("workbench-remove-project", T("removal.title"), T("removal.about"), KEYWORDS.removal),
            ],
            dialog: { id: "remove-project", title: T("removal.title"), size: "normal", editors: [] },
        },
        {
            id: "publishing",
            load: () => require("./publishing.js"),
            icon: "globe",
            title: T("page.publishing"),
            description: T("page.publishing.about"),
            editors: ["publishingName"],
            entries: [
                entry("workbench-publishing-account", T("publishing.account"), null, KEYWORDS.publishing),
                entry("workbench-publishing-new", T("publishing.new"), T("publishing.newAbout"), KEYWORDS.publishing),
                entry("workbench-publishing-repository", T("page.publishing"), T("page.publishing.about"), KEYWORDS.publishing),
                entry("workbench-publishing-check", T("publishing.check"), T("publishing.checkAbout"), KEYWORDS.publishing),
                entry("workbench-publishing-sync", T("publishing.sync"), T("publishing.syncAbout"), KEYWORDS.publishing),
                entry("workbench-publishing-disconnect", T("common.disconnect"), T("publishing.disconnectAbout"), KEYWORDS.publishing),
            ],
        },
        {
            id: "overleaf",
            load: () => require("./overleaf.js"),
            icon: "cloud-upload",
            title: T("page.overleaf"),
            description: T("page.overleaf.about"),
            editors: [],
            entries: [
                entry("workbench-overleaf-token", T("overleaf.token"), T("overleaf.token.about"), KEYWORDS.overleaf),
                entry("workbench-overleaf-link", T("overleaf.papers"), T("overleaf.papers.about"), KEYWORDS.overleaf),
                entry("workbench-overleaf-papers", T("overleaf.sync"), T("page.overleaf.about"), KEYWORDS.overleaf),
            ],
            dialog: { id: "overleaf", title: T("overleaf.link.title"), size: "normal", editors: ["overleafToken", "overleafFolder", "overleafUrl"] },
        },
        {
            id: "computer",
            load: () => require("./computer.js"),
            icon: "monitor",
            title: T("server.thisComputer"),
            description: T("page.computer.about"),
            editors: [],
            entries: [
                entry("workbench-processor", T("computer.processor"), null, KEYWORDS.computer),
                entry("workbench-memory", T("computer.memory"), null, KEYWORDS.computer),
                entry("workbench-graphics", T("computer.graphics"), null, KEYWORDS.computer),
                entry("workbench-fits", T("computer.fits.title"), null, KEYWORDS.fits),
                entry("workbench-disk", T("storage.title"), null, KEYWORDS.storage),
                entry("workbench-relocation", T("relocation.title"), T("relocation.about"), KEYWORDS.relocation),
            ],
        },
    ];
}

module.exports = { list, EDITORS };
