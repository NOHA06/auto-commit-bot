const fs = require('fs');
const path = require('path');

// ==========================================
// 📚 DICTIONNAIRE TECH DU JOUR - NOHA06
// ==========================================
//
// Le bot tourne 4 fois par jour. Chaque passage (« créneau »)
// produit un contenu différent, donc un commit différent :
//
//   node bot.js --slot=notion   → notion du jour (Wikipédia) + fiche archivée
//   node bot.js --slot=quiz     → quiz du jour basé sur la notion
//   node bot.js --slot=astuce   → commande / astuce du jour
//   node bot.js --slot=recap    → statistiques, série, récap du dimanche
//
// Option de test : --date=AAAA-MM-JJ pour simuler une autre date.

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const NOTIONS_DIR = path.join(ROOT, 'notions');
const RECAPS_DIR = path.join(ROOT, 'recaps');

const FILES = {
    topics: path.join(DATA_DIR, 'topics.json'),
    astuces: path.join(DATA_DIR, 'astuces.json'),
    history: path.join(DATA_DIR, 'history.json'),
    quiz: path.join(DATA_DIR, 'quiz.json'),
    astucesLog: path.join(DATA_DIR, 'astuces-log.json'),
    stats: path.join(DATA_DIR, 'stats.json'),
    readme: path.join(ROOT, 'README.md'),
    notionsIndex: path.join(NOTIONS_DIR, 'README.md')
};

const TIME_ZONE = 'Africa/Abidjan';
const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT = 10000;
const SKIP_DAYS = 30;        // une notion introuvable est ignorée pendant 30 jours
const MAX_HISTORY = 1000;    // garde-fou sur la taille de l'historique
const MAX_LOG = 60;          // quiz et astuces conservés dans les fichiers de suivi
const SLOTS = ['notion', 'quiz', 'astuce', 'recap'];

const GITHUB_USER = 'NOHA06';

// ==========================================
// 1. OUTILS GÉNÉRAUX
// ==========================================

function parseArgs() {
    const args = Object.fromEntries(
        process.argv.slice(2)
            .filter(arg => arg.startsWith('--'))
            .map(arg => {
                const [key, ...rest] = arg.slice(2).split('=');
                return [key, rest.join('=') || true];
            })
    );

    const slot = args.slot || 'notion';

    if (!SLOTS.includes(slot)) {
        throw new Error(`Créneau inconnu : ${slot} (attendu : ${SLOTS.join(', ')})`);
    }

    if (args.date && !/^\d{4}-\d{2}-\d{2}$/.test(args.date)) {
        throw new Error('Format de --date invalide (attendu : AAAA-MM-JJ).');
    }

    return { slot, date: args.date };
}

function readJSON(file, fallback) {
    if (!fs.existsSync(file)) return fallback;

    const content = fs.readFileSync(file, 'utf8').trim();
    if (!content) return fallback;

    try {
        return JSON.parse(content);
    } catch (error) {
        throw new Error(`Fichier JSON illisible (${path.basename(file)}) : ${error.message}`);
    }
}

function writeFile(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });

    const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (previous === content) return false;

    fs.writeFileSync(file, content, 'utf8');
    return true;
}

function writeJSON(file, data) {
    return writeFile(file, JSON.stringify(data, null, 2) + '\n');
}

function getDateInfo(override) {
    const now = override ? new Date(`${override}T12:00:00Z`) : new Date();

    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-CA', {
            timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(now).map(part => [part.type, part.value])
    );

    const date = `${parts.year}-${parts.month}-${parts.day}`;

    return {
        now,
        date,
        weekday: new Date(`${date}T00:00:00Z`).getUTCDay(), // 0 = dimanche
        formatted: new Intl.DateTimeFormat('fr-FR', {
            timeZone: TIME_ZONE, day: '2-digit', month: 'long', year: 'numeric'
        }).format(now),
        time: new Intl.DateTimeFormat('fr-FR', {
            timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit'
        }).format(now)
    };
}

function addDays(date, days) {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

function daysBetween(a, b) {
    return Math.round(
        (new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000
    );
}

// Semaine ISO, ex. « 2026-W51 »
function isoWeek(date) {
    const d = new Date(`${date}T00:00:00Z`);
    const day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - day);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
    return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

// Générateur pseudo-aléatoire déterministe : même date → même résultat
function seededRandom(seedText) {
    let seed = 0;
    for (const char of seedText) {
        seed = (Math.imul(31, seed) + char.charCodeAt(0)) | 0;
    }
    return function () {
        seed = (seed + 0x6D2B79F5) | 0;
        let t = seed;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function shuffle(items, random) {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

function topicLabel(name) {
    return name.replace(/_/g, ' ').replace(/\s*\(.*\)\s*$/, '').trim();
}

function slugify(value) {
    return String(value)
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanMarkdown(value) {
    return String(value)
        .replace(/\r?\n/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/\|/g, '\\|')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .trim();
}

function archivePath(notion) {
    const year = notion.date.slice(0, 4);
    return `notions/${year}/${notion.date}-${slugify(notion.title)}.md`;
}

// ==========================================
// 2. CHARGEMENT DES DONNÉES
// ==========================================

function loadState() {
    const catalog = readJSON(FILES.topics, null);
    if (!catalog || !Array.isArray(catalog.topics)) {
        throw new Error('data/topics.json manquant ou invalide.');
    }

    const astuces = readJSON(FILES.astuces, []);
    if (!Array.isArray(astuces) || astuces.length === 0) {
        throw new Error('data/astuces.json manquant ou vide.');
    }

    const history = readJSON(FILES.history, { version: 2, publications: [] });
    if (!Array.isArray(history.publications)) {
        throw new Error('Format historique invalide.');
    }
    history.version = 2;
    history.skipped = history.skipped || {};

    return {
        catalog,
        astuces,
        history,
        quiz: readJSON(FILES.quiz, { quizzes: [] }),
        astucesLog: readJSON(FILES.astucesLog, { entries: [] }),
        stats: readJSON(FILES.stats, {})
    };
}

function categoryIcon(catalog, category) {
    return catalog.categories?.[category]?.icon || '📚';
}

// ==========================================
// 3. NOTION DU JOUR
// ==========================================

// Ordre de priorité :
//   1. les notions jamais publiées (dans l'ordre du catalogue)
//   2. puis celles publiées il y a le plus longtemps (nouveau cycle)
// Les notions introuvables récemment sont mises de côté 30 jours.
function orderCandidates(state, today) {
    const { catalog, history } = state;
    const lastPublished = new Map();

    for (const item of history.publications) {
        lastPublished.set(item.topic, item.date);
    }

    const recentlySkipped = name => {
        const failedOn = history.skipped[name];
        return failedOn && daysBetween(failedOn, today) < SKIP_DAYS;
    };

    const usable = catalog.topics.filter(topic => !recentlySkipped(topic.name));

    const fresh = usable.filter(topic => !lastPublished.has(topic.name));
    const recycled = usable
        .filter(topic => lastPublished.has(topic.name))
        .sort((a, b) => lastPublished.get(a.name).localeCompare(lastPublished.get(b.name)));

    return [...fresh, ...recycled];
}

async function fetchTopic(topic) {
    const url = `https://fr.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topic.name)}`;
    let lastError;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            console.log(`📡 Recherche : ${topic.name} (${attempt}/${MAX_ATTEMPTS})`);

            const response = await fetch(url, {
                headers: { 'User-Agent': `${GITHUB_USER}-TechDictionary/3.0 (github.com/${GITHUB_USER})` },
                signal: AbortSignal.timeout(REQUEST_TIMEOUT)
            });

            // 404 : la page n'existe pas, inutile de réessayer
            if (response.status === 404) {
                const error = new Error('Page introuvable (404).');
                error.permanent = true;
                throw error;
            }

            if (!response.ok) throw new Error(`HTTP ${response.status}`);

            const data = await response.json();

            if (data.type === 'disambiguation') {
                const error = new Error("Page d'homonymie.");
                error.permanent = true;
                throw error;
            }

            if (!data.extract || !data.title || !data.content_urls?.desktop?.page) {
                throw new Error('Contenu Wikipédia incomplet.');
            }

            const extract = data.extract.replace(/\s+/g, ' ').trim();

            if (extract.length < 80) {
                const error = new Error('Définition trop courte.');
                error.permanent = true;
                throw error;
            }

            return {
                topic: topic.name,
                title: data.title,
                extract,
                url: data.content_urls.desktop.page,
                category: topic.category
            };
        } catch (error) {
            lastError = error;
            console.error(`⚠️ Tentative ${attempt} échouée : ${error.message}`);

            if (error.permanent) break;
            if (attempt < MAX_ATTEMPTS) {
                await new Promise(resolve => setTimeout(resolve, attempt * 1500));
            }
        }
    }

    throw lastError;
}

async function ensureNotion(state, dateInfo) {
    const { history, catalog } = state;
    const existing = history.publications.find(item => item.date === dateInfo.date);

    if (existing) {
        console.log(`ℹ️ Notion déjà publiée aujourd'hui : ${existing.title}`);
        return { notion: existing, created: false };
    }

    let result = null;

    for (const topic of orderCandidates(state, dateInfo.date)) {
        try {
            result = await fetchTopic(topic);
            break;
        } catch (error) {
            console.error(`❌ Notion ignorée : ${topic.name}`);
            if (error.permanent) history.skipped[topic.name] = dateInfo.date;
        }
    }

    if (!result) {
        throw new Error('Aucune notion valide disponible. Publication annulée.');
    }

    const notion = {
        ...result,
        icon: categoryIcon(catalog, result.category),
        date: dateInfo.date,
        publishedAt: dateInfo.now.toISOString()
    };

    history.publications.push(notion);
    history.publications.sort((a, b) => a.date.localeCompare(b.date));
    history.publications = history.publications.slice(-MAX_HISTORY);

    console.log(`✅ Nouvelle notion : ${notion.title}`);
    return { notion, created: true };
}

// ==========================================
// 4. ARCHIVE DES NOTIONS
// ==========================================

function renderNotionFile(notion, state) {
    const quiz = state.quiz.quizzes.find(item => item.date === notion.date);

    let quizBlock = '';
    if (quiz) {
        quizBlock = `
## 🧠 Quiz associé

**${cleanMarkdown(quiz.question)}**

${quiz.options.map((option, i) => `- ${'ABCD'[i]}. ${cleanMarkdown(option)}`).join('\n')}

<details>
<summary>Voir la réponse</summary>

**${'ABCD'[quiz.answer]}. ${cleanMarkdown(quiz.options[quiz.answer])}**

</details>
`;
    }

    return `# ${notion.icon || '📚'} ${cleanMarkdown(notion.title)}

| Catégorie | Publiée le | Source |
|:---|:---:|:---:|
| ${cleanMarkdown(notion.category)} | ${notion.date} | [Wikipédia](${notion.url}) |

## 📖 Définition

> ${cleanMarkdown(notion.extract)}
${quizBlock}
---

[⬅️ Toutes les notions](../README.md) · [🏠 Accueil](../../README.md)

<sub>Extrait de Wikipédia, sous licence [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/deed.fr).</sub>
`;
}

function renderNotionsIndex(state) {
    const { history, catalog } = state;
    const byCategory = new Map();

    // Dernière publication de chaque notion seulement
    const latest = new Map();
    for (const item of history.publications) latest.set(item.topic, item);

    for (const item of latest.values()) {
        if (!byCategory.has(item.category)) byCategory.set(item.category, []);
        byCategory.get(item.category).push(item);
    }

    const order = Object.keys(catalog.categories || {});
    const categories = [...byCategory.keys()].sort(
        (a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99)
    );

    const sections = categories.map(category => {
        const items = byCategory.get(category)
            .sort((a, b) => a.title.localeCompare(b.title, 'fr'))
            .map(item => `- [${cleanMarkdown(item.title)}](${archivePath(item).replace('notions/', '')}) — <sub>${item.date}</sub>`)
            .join('\n');

        return `## ${categoryIcon(catalog, category)} ${category} (${byCategory.get(category).length})\n\n${items}`;
    }).join('\n\n');

    return `# 📖 Index du Dictionnaire Tech

Toutes les notions publiées, classées par catégorie.

**${latest.size}** notions sur **${catalog.topics.length}** au catalogue.

${sections}

---

[🏠 Retour à l'accueil](../README.md)
`;
}

function writeArchive(state) {
    let changed = false;

    for (const notion of state.history.publications) {
        const file = path.join(ROOT, archivePath(notion));
        changed = writeFile(file, renderNotionFile(notion, state)) || changed;
    }

    changed = writeFile(FILES.notionsIndex, renderNotionsIndex(state)) || changed;
    return changed;
}

// ==========================================
// 5. QUIZ DU JOUR
// ==========================================

function buildQuiz(notion, state) {
    const random = seededRandom(`quiz-${notion.date}`);
    const correct = notion.title;

    // Masquer le nom de la notion dans la définition
    let definition = notion.extract;
    const toMask = [...new Set([notion.title, topicLabel(notion.topic)])]
        .sort((a, b) => b.length - a.length);

    for (const word of toMask) {
        definition = definition.replace(new RegExp(escapeRegExp(word), 'gi'), '████');
    }

    // Garder une définition courte (2 phrases maximum)
    const sentences = definition.match(/[^.!?]+[.!?]+/g) || [definition];
    definition = sentences.slice(0, 2).join(' ').trim();

    // Trois mauvaises réponses, de préférence dans la même catégorie
    const others = state.catalog.topics
        .filter(topic => topic.name !== notion.topic)
        .map(topic => ({ ...topic, label: topicLabel(topic.name) }))
        .filter(topic => topic.label.toLowerCase() !== correct.toLowerCase());

    const sameCategory = shuffle(others.filter(t => t.category === notion.category), random);
    const otherCategory = shuffle(others.filter(t => t.category !== notion.category), random);
    const distractors = [...sameCategory, ...otherCategory].slice(0, 3).map(t => t.label);

    const options = shuffle([correct, ...distractors], random);

    return {
        date: notion.date,
        topic: notion.topic,
        question: 'Quelle notion correspond à cette définition ?',
        definition,
        options,
        answer: options.indexOf(correct)
    };
}

function ensureQuiz(state, notion) {
    const existing = state.quiz.quizzes.find(item => item.date === notion.date);
    if (existing) {
        console.log('ℹ️ Quiz déjà généré aujourd\'hui.');
        return { quiz: existing, created: false };
    }

    const quiz = buildQuiz(notion, state);
    state.quiz.quizzes.push(quiz);
    state.quiz.quizzes = state.quiz.quizzes.slice(-MAX_LOG);

    console.log('✅ Quiz du jour généré.');
    return { quiz, created: true };
}

// ==========================================
// 6. ASTUCE DU JOUR
// ==========================================

function ensureAstuce(state, dateInfo) {
    const log = state.astucesLog.entries;
    const existing = log.find(item => item.date === dateInfo.date);

    if (existing) {
        console.log('ℹ️ Astuce déjà publiée aujourd\'hui.');
        return { astuce: existing, created: false };
    }

    const lastUsed = new Map(log.map(item => [item.id, item.date]));
    const random = seededRandom(`astuce-${dateInfo.date}`);

    const fresh = shuffle(state.astuces.filter(a => !lastUsed.has(a.id)), random);
    const recycled = state.astuces
        .filter(a => lastUsed.has(a.id))
        .sort((a, b) => lastUsed.get(a.id).localeCompare(lastUsed.get(b.id)));

    const chosen = fresh[0] || recycled[0];
    const astuce = { date: dateInfo.date, ...chosen };

    log.push(astuce);
    state.astucesLog.entries = log.slice(-MAX_LOG);

    console.log(`✅ Astuce du jour : ${astuce.command}`);
    return { astuce, created: true };
}

// ==========================================
// 7. STATISTIQUES ET RÉCAP
// ==========================================

function computeStreaks(dates, today) {
    const set = new Set(dates);
    const sorted = [...set].sort();

    let longest = 0;
    let run = 0;
    let previous = null;

    for (const date of sorted) {
        run = previous && daysBetween(previous, date) === 1 ? run + 1 : 1;
        longest = Math.max(longest, run);
        previous = date;
    }

    // Série en cours : jusqu'à aujourd'hui, ou hier si rien encore aujourd'hui
    let cursor = set.has(today) ? today : addDays(today, -1);
    let current = 0;
    while (set.has(cursor)) {
        current++;
        cursor = addDays(cursor, -1);
    }

    return { current, longest };
}

function computeStats(state, dateInfo) {
    const { history, catalog, quiz, astucesLog } = state;
    const distinct = new Set(history.publications.map(item => item.topic));

    const perCategory = {};
    for (const item of history.publications) {
        perCategory[item.category] = (perCategory[item.category] || 0) + 1;
    }

    const streaks = computeStreaks(history.publications.map(i => i.date), dateInfo.date);

    return {
        updatedOn: dateInfo.date,
        updatedAt: dateInfo.now.toISOString(),
        publications: history.publications.length,
        distinctNotions: distinct.size,
        catalogSize: catalog.topics.length,
        progress: Math.round((distinct.size / catalog.topics.length) * 100),
        quizzes: quiz.quizzes.length,
        astuces: astucesLog.entries.length,
        currentStreak: streaks.current,
        longestStreak: streaks.longest,
        firstPublication: history.publications[0]?.date || null,
        perCategory
    };
}

function writeWeeklyRecap(state, dateInfo) {
    // Le récap hebdomadaire est publié le dimanche
    if (dateInfo.weekday !== 0) return false;

    const week = isoWeek(dateInfo.date);
    const monday = addDays(dateInfo.date, -6);
    const inWeek = item => item.date >= monday && item.date <= dateInfo.date;

    const notions = state.history.publications.filter(inWeek);
    const astuces = state.astucesLog.entries.filter(inWeek);
    const quizzes = state.quiz.quizzes.filter(inWeek);

    const notionRows = notions.length
        ? notions.map(n => `| ${n.date} | ${n.icon || '📚'} [${cleanMarkdown(n.title)}](../${archivePath(n)}) | ${cleanMarkdown(n.category)} |`).join('\n')
        : '| - | Aucune notion cette semaine | - |';

    const astuceRows = astuces.length
        ? astuces.map(a => `| ${a.date} | ${cleanMarkdown(a.tool)} | \`${a.command.replace(/`/g, "'")}\` |`).join('\n')
        : '| - | - | Aucune astuce |';

    const content = `# 🗓️ Récap de la semaine ${week}

Du **${monday}** au **${dateInfo.date}**.

| 📚 Notions | 🧠 Quiz | 🛠️ Astuces | 🔥 Série en cours |
|:---:|:---:|:---:|:---:|
| **${notions.length}** | **${quizzes.length}** | **${astuces.length}** | **${state.stats.currentStreak || 0} jours** |

## 📚 Notions de la semaine

| Date | Notion | Catégorie |
|:---:|:---|:---|
${notionRows}

## 🛠️ Astuces de la semaine

| Date | Outil | Commande |
|:---:|:---|:---|
${astuceRows}

---

[🏠 Retour à l'accueil](../README.md)
`;

    return writeFile(path.join(RECAPS_DIR, `${week}.md`), content);
}

// ==========================================
// 8. GÉNÉRATION DU README
// ==========================================

function badge(label, value, color) {
    const enc = text => encodeURIComponent(String(text)).replace(/-/g, '--').replace(/_/g, '__');
    return `<img src="https://img.shields.io/badge/${enc(label)}-${enc(value)}-${color}?style=for-the-badge" alt="${label} : ${value}">`;
}

function generateReadme(state, dateInfo) {
    const { history, catalog } = state;
    const stats = computeStats(state, dateInfo);

    const current = history.publications.find(i => i.date === dateInfo.date)
        || history.publications.at(-1);
    const quiz = state.quiz.quizzes.find(q => q.date === dateInfo.date);
    const astuce = state.astucesLog.entries.find(a => a.date === dateInfo.date);

    const notionBlock = current ? `<details open>
<summary><strong>${current.icon || '📚'} ${cleanMarkdown(current.category)} — ${cleanMarkdown(current.title)}</strong></summary>

<br>

> ${cleanMarkdown(current.extract)}

<br>

<div align="right">

**📖 [Lire la fiche](${archivePath(current)}) · [Source Wikipédia](${current.url})**

</div>

</details>` : '_La notion du jour arrive bientôt._';

    const quizBlock = quiz ? `> ${cleanMarkdown(quiz.definition)}

**${cleanMarkdown(quiz.question)}**

${quiz.options.map((option, i) => `- **${'ABCD'[i]}.** ${cleanMarkdown(option)}`).join('\n')}

<details>
<summary>👀 Voir la réponse</summary>

<br>

✅ **${'ABCD'[quiz.answer]}. ${cleanMarkdown(quiz.options[quiz.answer])}**

</details>` : '_Le quiz du jour est publié vers midi._';

    const astuceBlock = astuce ? `**${cleanMarkdown(astuce.tool)}** — ${cleanMarkdown(astuce.tip)}

\`\`\`bash
${astuce.command}
\`\`\`` : '_L\'astuce du jour est publiée en fin d\'après-midi._';

    const recent = [...history.publications].reverse().slice(0, 10);
    const recentRows = recent.length
        ? recent.map((item, index) =>
            `| ${index + 1} | ${item.date} | ${item.icon || '📚'} [${cleanMarkdown(item.title)}](${archivePath(item)}) | ${cleanMarkdown(item.category)} | [Wikipédia](${item.url}) |`
        ).join('\n')
        : '| - | - | Aucune publication | - | - |';

    const themeRows = Object.entries(catalog.categories || {})
        .map(([name, info]) => `| ${info.icon} ${name} | ${cleanMarkdown(info.description)} | ${stats.perCategory[name] || 0} |`)
        .join('\n');

    const recaps = fs.existsSync(RECAPS_DIR)
        ? fs.readdirSync(RECAPS_DIR).filter(f => f.endsWith('.md')).sort().reverse().slice(0, 4)
        : [];
    const recapLinks = recaps.length
        ? recaps.map(f => `[${f.replace('.md', '')}](recaps/${f})`).join(' · ')
        : '_Le premier récap sera publié dimanche._';

    return `<!--
  Dictionnaire Tech du Jour
  Projet automatisé - ${GITHUB_USER}
  Généré le ${dateInfo.date}
-->

<div align="center">

# 📚 DICTIONNAIRE TECH

### Comprendre une technologie, une notion à la fois.

<p>
  ${badge('Série', `${stats.currentStreak} jours`, 'F97316')}
  ${badge('Notions', `${stats.distinctNotions}/${stats.catalogSize}`, '7C3AED')}
  ${badge('Quiz', stats.quizzes, '00A859')}
  ${badge('Powered by', GITHUB_USER, '2A7DE1')}
</p>

*Chaque jour : une notion, un quiz, une astuce et un bilan — publiés automatiquement.*

</div>

---

## 💡 LA NOTION DU JOUR

${notionBlock}

---

## 🧠 LE QUIZ DU JOUR

${quizBlock}

---

## 🛠️ L'ASTUCE DU JOUR

${astuceBlock}

---

## 📊 LE DICTIONNAIRE EN CHIFFRES

<div align="center">

| 📚 Notions publiées | 🎯 Progression | 🔥 Série en cours | 🏆 Meilleure série |
|:---:|:---:|:---:|:---:|
| **${stats.distinctNotions}** | **${stats.progress} %** | **${stats.currentStreak} j** | **${stats.longestStreak} j** |

</div>

---

## 🕘 HISTORIQUE DES DÉCOUVERTES

Les dix dernières notions. 👉 **[Voir toutes les notions par catégorie](notions/README.md)**

| # | Date | Notion | Catégorie | Source |
|:---:|:---:|:---|:---|:---:|
${recentRows}

---

## 🗓️ RÉCAPS HEBDOMADAIRES

${recapLinks}

---

## 🧭 LES THÉMATIQUES EXPLORÉES

| Domaine | Description | Notions |
|:---|:---|:---:|
${themeRows}

---

## ⚙️ À PROPOS DU PROJET

**Le Dictionnaire Tech du Jour** est un projet d'automatisation développé avec Node.js et GitHub Actions.

**Le programme d'une journée :**

| Heure (Abidjan) | Publication |
|:---:|:---|
| ~06h | 💡 Notion du jour, récupérée sur Wikipédia et archivée dans \`notions/\` |
| ~11h | 🧠 Quiz généré à partir de la notion |
| ~16h | 🛠️ Commande ou astuce du jour (Git, Linux, Docker, npm…) |
| ~19h | 📊 Statistiques, série et récap hebdomadaire le dimanche |

<sub>Les heures sont indicatives : GitHub Actions peut décaler les tâches planifiées.</sub>

---

<div align="center">

### 🌱 APPRENDRE • EXPLORER • COMPRENDRE

**Un jour, une notion, une nouvelle connaissance.**

Développé avec curiosité par **[${GITHUB_USER}](https://github.com/${GITHUB_USER})** 👩🏾‍💻

<sub>Dernière synchronisation : ${dateInfo.formatted} à ${dateInfo.time} (heure d'Abidjan) · Définitions issues de Wikipédia (CC BY-SA 4.0)</sub>

</div>
`;
}

// ==========================================
// 9. PROGRAMME PRINCIPAL
// ==========================================

function setOutput(name, value) {
    if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value.replace(/\n/g, ' ')}\n`);
    }
}

async function main() {
    const { slot, date } = parseArgs();
    const dateInfo = getDateInfo(date);
    const state = loadState();

    console.log('\n====================================');
    console.log(`📚 DICTIONNAIRE TECH — créneau « ${slot} »`);
    console.log(`📅 ${dateInfo.formatted}`);
    console.log('====================================\n');

    let message = '';

    // Chaque créneau s'assure que la notion du jour existe :
    // si le passage du matin a raté, le suivant la rattrape.
    const { notion, created: notionCreated } = await ensureNotion(state, dateInfo);

    if (slot === 'notion') {
        message = `docs(notion): ${notion.title} ${notion.icon || '📚'}`;
    }

    if (slot === 'quiz') {
        ensureQuiz(state, notion);
        message = `feat(quiz): quiz du jour sur « ${notion.title} » 🧠`;
    }

    if (slot === 'astuce') {
        const { astuce } = ensureAstuce(state, dateInfo);
        message = `docs(astuce): ${astuce.tool} — ${astuce.command} 🛠️`;
    }

    if (slot === 'recap') {
        state.stats = computeStats(state, dateInfo);
        writeJSON(FILES.stats, state.stats);
        const weekly = writeWeeklyRecap(state, dateInfo);
        message = weekly
            ? `chore(recap): récap de la semaine ${isoWeek(dateInfo.date)} 🗓️`
            : `chore(stats): bilan du jour — série de ${state.stats.currentStreak} jours 📊`;
    }

    if (notionCreated && slot !== 'notion') {
        message += ' (+ notion du jour rattrapée)';
    }

    // Sauvegarde
    writeJSON(FILES.history, state.history);
    writeJSON(FILES.quiz, state.quiz);
    writeJSON(FILES.astucesLog, state.astucesLog);
    writeArchive(state);
    writeFile(FILES.readme, generateReadme(state, dateInfo));

    setOutput('message', message);

    console.log('\n====================================');
    console.log('🎉 TERMINÉ');
    console.log(`📝 Message de commit : ${message}`);
    console.log('====================================\n');
}

main().catch(error => {
    console.error('\n🚨 ERREUR FATALE :', error.message);
    process.exitCode = 1;
});
