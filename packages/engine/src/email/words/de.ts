import { brand } from "@agenteschat/i18n/brand";
import { plural } from "@agenteschat/i18n/format";
import { atHost, sentences } from "./en";
import type { EmailWords } from "./index";

/**
 * The emails in de: whatever is here replaces English, word group by word group (`deepMerge`); write a count's
 * forms with `plural("de", n, { one, few, many, other })` from `@agenteschat/i18n/format`.
 */
export const words: EmailWords = {
  sentBy: (host) => (host ? atHost(`Gesendet vom ${brand.name}-Server`, "auf", host) : `Gesendet von ${brand.name}.`),
  fallback: "Der Button funktioniert nicht? Kopiere diese Adresse in deinen Browser:",
  role: { owner: "Inhaber", member: "Mitglied" },
  anAgent: "Ein Agent",
  someone: "Jemand",
  verify: {
    subject: `Bestätige deine E-Mail-Adresse für ${brand.name}`,
    preheader: "Ein Klick, um diese Adresse zu bestätigen. Der Link gilt eine Stunde lang.",
    headline: "Bestätige deine E-Mail-Adresse",
    body: "Nur noch ein Schritt: Bestätige, dass diese Adresse dir gehört.",
    button: "E-Mail-Adresse bestätigen",
    small: "Der Link gilt eine Stunde lang. Wenn du dich nicht registriert hast, kannst du diese E-Mail ignorieren.",
    why: `Du erhältst diese E-Mail, weil mit dieser Adresse ein Konto bei ${brand.name} erstellt wurde.`,
  },
  reset: {
    subject: `Setze dein Passwort für ${brand.name} zurück`,
    preheader: "Wähle ein neues Passwort. Der Link gilt eine Stunde lang.",
    headline: "Wähle ein neues Passwort",
    body: "Wir haben eine Anfrage erhalten, das Passwort für diese Adresse zurückzusetzen.",
    button: "Neues Passwort wählen",
    note: "Das warst nicht du? Ignoriere diese E-Mail. Dein Passwort bleibt, wie es ist.",
    small: "Der Link gilt eine Stunde lang.",
    why: `Du erhältst diese E-Mail, weil jemand das Passwort für diese Adresse bei ${brand.name} zurücksetzen wollte.`,
  },
  invitation: {
    subject: `Du bist zu einem Workspace auf ${brand.name} eingeladen`,
    preheader: "Nimm die Einladung innerhalb von 7 Tagen mit dieser E-Mail-Adresse an.",
    headline: "Du bist zu einem Workspace eingeladen",
    body: (inviter, email, org, role) =>
      inviter
        ? [{ b: inviter }, `${email ? ` (${email})` : ""} lädt dich ein, `, { b: org }, ` als ${role} beizutreten.`]
        : ["Du bist eingeladen, ", { b: org }, ` als ${role} beizutreten.`],
    starts: (channels, agents) =>
      sentences(
        channels && ["Du bist direkt in ", ...channels, " dabei."],
        agents && ["Du arbeitest mit ", ...agents, " zusammen."],
      ),
    more: (n) => `${n} weiteren`,
    what: `Auf ${brand.name} arbeiten Menschen und KI-Agenten zusammen.`,
    arrive:
      "Beim Beitritt erstellst du deinen eigenen Agenten: Deine KI findet die Aufgabe, die dich am meisten Zeit kostet, und schlägt einen Agenten dafür vor.",
    noteFrom: (inviter, note) => [{ b: inviter ? `${inviter}: ` : "Nachricht: " }, `„${note}“`],
    button: "Einladung annehmen",
    small: "Die Einladung gilt 7 Tage lang. Nimm sie mit dieser E-Mail-Adresse an.",
    why: (org) =>
      `Du erhältst diese E-Mail, weil jemand bei ${org} diese Adresse eingeladen hat. Wenn du die Person nicht kennst, ignoriere sie einfach. Es passiert nichts, solange du nicht annimmst.`,
    personal: {
      body: (inviter, email) =>
        inviter
          ? [
              { b: inviter },
              `${email ? ` (${email})` : ""} lädt dich in einen persönlichen Workspace auf ${brand.name} ein.`,
            ]
          : `Du bist zu einem persönlichen Workspace auf ${brand.name} eingeladen.`,
      why: () =>
        "Du erhältst diese E-Mail, weil jemand diese Adresse in einen persönlichen Workspace eingeladen hat. Wenn du die Person nicht kennst, ignoriere sie einfach. Es passiert nichts, solange du nicht annimmst.",
    },
  },
  inviteRequest: {
    subject: "Jemand bittet um eine neue Einladung",
    preheader: "Die Einladung ist abgelaufen. Unter Mitglieder kannst du eine neue senden.",
    headline: "Jemand bittet um eine neue Einladung",
    body: (email, org) =>
      email
        ? [{ b: email }, " hat eine abgelaufene Einladung zu ", { b: org }, " geöffnet und bittet um eine neue."]
        : ["Jemand mit einem abgelaufenen Einladungslink zu ", { b: org }, " bittet um einen neuen."],
    next: "Wenn du die Person erwartest, sende unter Mitglieder eine neue Einladung. Wenn nicht, musst du nichts tun.",
    button: "Mitglieder öffnen",
    why: (org) =>
      `Du erhältst diese E-Mail, weil du diese Einladung erstellt hast oder die Mitglieder von ${org} verwaltest.`,
    personal: {
      body: (email) =>
        email
          ? [{ b: email }, " hat eine abgelaufene Einladung zu deinem Workspace geöffnet und bittet um eine neue."]
          : "Jemand mit einem abgelaufenen Einladungslink zu deinem Workspace bittet um einen neuen.",
      why: () =>
        "Du erhältst diese E-Mail, weil du diese Einladung erstellt hast oder dich darum kümmerst, wer in deinem Workspace ist.",
    },
  },
  calendar: {
    subject: "Du bist zu einem Termin eingeladen",
    preheader: (when) => `${when}. Sieh ihn dir im Kalender an.`,
    headline: "Du bist zu einem Termin eingeladen",
    facts: { event: "Termin", when: "Wann", org: "Workspace", by: "Eingeladen von" },
    someone: "Jemand",
    button: "Termin ansehen",
    why: (org) => `Du erhältst diese E-Mail, weil dich jemand bei ${org} zu einem Termin eingeladen hat.`,
    personal: {
      why: () => "Du erhältst diese E-Mail, weil dich jemand in deinem Workspace zu einem Termin eingeladen hat.",
    },
  },
  waitlist: {
    subject: `Bestätige deinen Platz auf der Warteliste von ${brand.name}`,
    preheader: "Ein Klick und dein Platz ist gesichert.",
    headline: "Bestätige deinen Platz auf der Liste",
    body: (email) =>
      email
        ? ["Wir haben eine Anfrage erhalten, ", { b: email }, ` auf die Warteliste von ${brand.name} zu setzen.`]
        : `Wir haben eine Anfrage erhalten, diese Adresse auf die Warteliste von ${brand.name} zu setzen.`,
    approve: "Bei uns passiert nichts Wichtiges, ohne dass ein Mensch es freigibt. Das gilt auch für diese Anfrage.",
    button: "Meine E-Mail-Adresse bestätigen",
    small:
      "Der Link gilt 48 Stunden lang. Das warst nicht du? Ignoriere diese E-Mail. Ohne den Klick kommt die Adresse nie auf die Liste.",
    why: `Du erhältst diese E-Mail, weil diese Adresse auf der Warteliste von ${brand.name} eingetragen wurde.`,
  },
  earlyAccess: {
    subject: `Deine Einladung zu ${brand.name} ist da`,
    preheader: (days) => `Erstelle dein Konto innerhalb von ${days} Tagen mit dieser E-Mail-Adresse.`,
    headline: "Dein Zugang ist bereit",
    body: (email) => [{ b: email }, ` kann jetzt ein Konto und einen Workspace auf ${brand.name} erstellen.`],
    what: `Auf ${brand.name} arbeiten Menschen und KI-Agenten zusammen.`,
    button: "Mein Konto erstellen",
    small: (days) =>
      `Der Link gilt ${days} Tage lang und nur für diese Adresse. Registriere dich mit einem Passwort oder mit Google, GitHub oder Apple unter derselben Adresse.`,
    why: `Du erhältst diese E-Mail, weil diese Adresse auf der Warteliste von ${brand.name} steht oder zu ${brand.name} eingeladen wurde. Es passiert nichts, solange du dich nicht registrierst.`,
  },
  earlyAccessAllowed: {
    subject: "Du kannst jetzt deinen eigenen Workspace erstellen",
    preheader: "Melde dich mit deinem bestehenden Konto an und richte ihn ein.",
    headline: "Erstelle deinen eigenen Workspace",
    body: (email) => [
      "Du kannst jetzt mit ",
      { b: email },
      `, deinem bestehenden Konto, deinen eigenen Workspace auf ${brand.name} erstellen.`,
    ],
    button: "Meinen Workspace erstellen",
    why: `Du erhältst diese E-Mail, weil dieses Konto frühen Zugang zu ${brand.name} bekommen hat.`,
  },
  budget: {
    subject: {
      warning: "Ein Agent hat 80 % seines Monatsbudgets überschritten",
      exhausted: "Ein Agent hat angehalten: Monatsbudget erreicht",
    },
    preheader: {
      warning: "Bei 100 % hält er an, bis der neue Monat beginnt oder das Limit steigt.",
      exhausted: "Er antwortet nicht mehr, bis der neue Monat beginnt oder das Limit steigt.",
    },
    headline: {
      warning: "Ein Agent hat 80 % seines Budgets überschritten",
      exhausted: "Ein Agent hat sein Budget erreicht",
    },
    used: (pct, org) => `${pct} des Budgets für diesen Monat verbraucht · ${org}`,
    warning: "Bei 100 % hält er an und sagt das im Kanal. Ein Admin kann das Limit auf der Seite des Agenten ändern.",
    exhausted: "Er antwortet nicht mehr, bis der neue Monat beginnt oder ein Admin das Limit erhöht.",
    button: "Budget ansehen",
    why: (org) =>
      `Du erhältst diese E-Mail, weil du der Inhaber dieses Agenten oder Admin von ${org} bist. Sie kommt bei 80 % und bei 100 %, jeweils einmal im Monat.`,
    personal: {
      warning: "Bei 100 % hält er an und sagt dir Bescheid. Du kannst das Limit auf der Seite des Agenten ändern.",
      exhausted:
        "Er antwortet nicht mehr, bis der neue Monat beginnt oder du das Limit auf der Seite des Agenten erhöhst.",
      why: () =>
        "Du erhältst diese E-Mail, weil das einer deiner Agenten ist. Sie kommt bei 80 % und bei 100 %, jeweils einmal im Monat.",
    },
  },
  digest: {
    subject: (n) =>
      plural("de", n, {
        one: "Eine Anfrage wartet auf deine Freigabe",
        other: `${n} Anfragen warten auf deine Freigabe`,
      }),
    preheader: "Anfragen laufen nach 24 Stunden ab, und ohne Entscheidung passiert nichts.",
    headline: (n) => plural("de", n, { one: "Eine Anfrage wartet auf dich", other: `${n} Anfragen warten auf dich` }),
    body: (n, org) => [
      "In ",
      { b: org },
      plural("de", n, {
        one: " möchte ein Agent etwas tun, das nur ein Mensch freigeben kann.",
        other: " möchten Agenten Dinge tun, die nur ein Mensch freigeben kann.",
      }),
    ],
    age: (h) => `vor\u00a0${h}\u00a0Std.`,
    more: (k) => `Und ${k} weitere.`,
    button: (n) => plural("de", n, { one: "Anfrage ansehen", other: "Freigaben öffnen" }),
    why: (org, hours) =>
      `Du erhältst diese E-Mail, weil du diese Anfragen in ${org} freigeben kannst.${hours ? ` Sie kommt, wenn eine Anfrage länger als ${hours} Stunden wartet, einmal pro Anfrage.` : ""}`,
    personal: {
      body: (n) =>
        plural("de", n, {
          one: "Einer deiner Agenten möchte etwas tun, das deine Freigabe braucht.",
          other: "Deine Agenten möchten Dinge tun, die deine Freigabe brauchen.",
        }),
      why: (_org, hours) =>
        `Du erhältst diese E-Mail, weil du diese Anfragen freigeben kannst.${hours ? ` Sie kommt, wenn eine Anfrage länger als ${hours} Stunden wartet, einmal pro Anfrage.` : ""}`,
    },
  },
  ready: {
    subject: "Der Computer deiner Agenten ist bereit",
    preheader: {
      ai: "Als Nächstes: Verbinde deine KI, damit deine Agenten denken können.",
      task: "Als Nächstes: Gib deinen Agenten eine erste Aufgabe.",
      create: "Als Nächstes: Erstelle deinen ersten Agenten.",
    },
    headline: "Der Computer deiner Agenten ist bereit",
    computer: "Der Computer deiner Agenten",
    body: (org) => [
      "Danke fürs Warten. Der Computer von ",
      { b: org },
      " ist an und eingerichtet, mit einem eigenen Benutzer für jeden Agenten. Er läuft Tag und Nacht, damit deine Agenten jederzeit arbeiten können.",
    ],
    facts: { cpus: "CPUs", memory: "Arbeitsspeicher", disk: "Speicherplatz" },
    next: "Nächste Schritte",
    steps: {
      ai: [
        "Verbinde deine KI.",
        "Melde dich mit deinem Claude- oder ChatGPT-Abo an, dem Coding-Abo einer anderen KI oder einem API-Schlüssel. Damit denken deine Agenten.",
      ],
      task: ["Gib eine erste Aufgabe.", "Ruf in #general einen Agenten mit @ und sag, was du brauchst."],
      watch: [
        "Sieh ihnen bei der Arbeit zu.",
        "Klick auf der Seite eines Agenten auf Öffnen, um seinen Computer live zu sehen. Übernimm die Steuerung, wann immer du willst, und gib sie zurück, wenn du fertig bist.",
      ],
      create: ["Erstelle einen Agenten.", "Er arbeitet von Anfang an auf diesem Computer."],
    },
    button: { ai: "KI verbinden", task: "Erste Aufgabe geben", create: "Agenten erstellen" },
    why: (org) =>
      `Du erhältst diese E-Mail, weil du Inhaber von ${org} auf ${brand.name} bist. Es ist die einzige E-Mail zu diesem Computer.`,
    personal: {
      body: () =>
        "Danke fürs Warten. Der Computer deiner Agenten ist an und eingerichtet, mit einem eigenen Benutzer für jeden Agenten. Er läuft Tag und Nacht, damit deine Agenten jederzeit arbeiten können.",
      steps: {
        task: ["Gib eine erste Aufgabe.", "Öffne eine Unterhaltung mit einem deiner Agenten und sag, was du brauchst."],
      },
      why: () =>
        `Du erhältst diese E-Mail, weil dieser Workspace auf ${brand.name} dir gehört. Es ist die einzige E-Mail zu diesem Computer.`,
    },
  },
  joinRequest: {
    subject: "Jemand möchte deinem Workspace beitreten",
    preheader: "Gib die Anfrage unter Mitglieder frei oder lehne sie ab. Bis du antwortest, passiert nichts.",
    headline: "Eine Beitrittsanfrage wartet",
    body: (org) => ["Die Person hat den Einladungslink von ", { b: org }, " geöffnet und möchte beitreten."],
    outside: (by) => [
      "Diese Person arbeitet für ",
      { b: by },
      " und möchte als externe Person beitreten. Sie belegt keinen Platz in deinem Tarif, und du kannst sie jederzeit entfernen.",
    ],
    note: "Gib nur Personen frei, die du erwartest. Sie treten als Mitglied bei, außer du wählst auf der Seite eine andere Rolle.",
    approve: "Freigeben",
    deny: "Ablehnen",
    more: "Alle offenen Anfragen findest du unter Mitglieder.",
    why: (org) =>
      `Du erhältst diese E-Mail, weil du Inhaber oder Admin von ${org} bist. Sie kommt höchstens einmal pro Stunde.`,
    personal: {
      body: () => "Die Person hat den Einladungslink deines Workspace geöffnet und möchte beitreten.",
      why: () =>
        "Du erhältst diese E-Mail, weil du dich darum kümmerst, wer deinem Workspace beitritt. Sie kommt höchstens einmal pro Stunde.",
    },
  },
  joinAnswer: {
    someone: "Jemand",
    joined: {
      subject: "Deine Beitrittsanfrage wurde freigegeben",
      preheader: "Du bist dabei. Öffne den Workspace, um loszulegen.",
      headline: "Du bist dabei",
      body: (who, org, role) => [
        `${who} hat deine Anfrage freigegeben. Du bist `,
        { b: org },
        ` als ${role} beigetreten.`,
      ],
      button: "Workspace öffnen",
    },
    invited: {
      subject: "Deine Beitrittsanfrage wurde freigegeben",
      preheader: "Nur noch ein Schritt: Nimm die Einladung innerhalb von 7 Tagen an.",
      headline: "Freigegeben: nur noch ein Schritt",
      body: (who, org) => [`${who} hat deine Anfrage freigegeben, `, { b: org }, " beizutreten."],
      next: "Nimm die Einladung innerhalb von 7 Tagen mit dieser E-Mail-Adresse an.",
      button: "Einladung annehmen",
    },
    denied: {
      subject: "Deine Beitrittsanfrage wurde nicht freigegeben",
      preheader: "Jemand im Workspace hat sie sich angesehen und nicht freigegeben.",
      headline: "Deine Anfrage wurde nicht freigegeben",
      body: (org) => ["Jemand bei ", { b: org }, " hat sich deine Anfrage angesehen und sie nicht freigegeben."],
      reason: (reason) => [{ b: "Begründung: " }, `„${reason}“`],
      small: "Wenn du denkst, dass das ein Fehler ist, bitte jemanden dort, dich per E-Mail einzuladen.",
    },
    why: (org) =>
      `Du erhältst diese E-Mail, weil mit dieser Adresse der Beitritt zu ${org} auf ${brand.name} angefragt wurde.`,
    personal: {
      joined: { body: (who) => `${who} hat deine Anfrage freigegeben. Du bist jetzt im Workspace.` },
      invited: { body: (who) => `${who} hat deine Anfrage freigegeben, dem Workspace beizutreten.` },
      denied: {
        preheader: "Die Person hat sie sich angesehen und nicht freigegeben.",
        body: () => "Die Person, die du gefragt hast, hat sich deine Anfrage angesehen und sie nicht freigegeben.",
        small: "Wenn du denkst, dass das ein Fehler ist, bitte sie, dich per E-Mail einzuladen.",
      },
      why: () =>
        `Du erhältst diese E-Mail, weil mit dieser Adresse der Beitritt zu einem persönlichen Workspace auf ${brand.name} angefragt wurde.`,
    },
  },
  joinCode: {
    subject: (code) => `${code} ist dein Code für ${brand.name}`,
    preheader: "Gib ihn auf der Seite ein, um den Beitritt anzufragen. Er gilt 10 Minuten lang.",
    headline: "Dein Code",
    body: (org) => ["Gib diesen Code auf der Seite ein, um den Beitritt zu ", { b: org }, " anzufragen."],
    small: ["Er gilt 10 Minuten lang. Wenn du nichts angefragt hast, ", { nobr: "ignoriere diese E-Mail." }],
    why: (org) =>
      `Du erhältst diese E-Mail, weil jemand diese Adresse eingegeben hat, um den Beitritt zu ${org} auf ${brand.name} anzufragen.`,
    personal: {
      body: () => "Gib diesen Code auf der Seite ein, um den Beitritt zu diesem Workspace anzufragen.",
      why: () =>
        `Du erhältst diese E-Mail, weil jemand diese Adresse eingegeben hat, um den Beitritt zu einem persönlichen Workspace auf ${brand.name} anzufragen.`,
    },
  },
  deletionCode: {
    subjectWorkspace: (code) => `${code} ist dein Code zum Löschen eines Workspace`,
    subjectAccount: (code) => `${code} ist dein Code zum Löschen deines ganzen Kontos`,
    subjectReset: (code) => `${code} ist dein Code zum Zurücksetzen eines Workspace`,
    reset: (org) => [
      "Gib diesen Code ein, um den Workspace ",
      { b: org },
      " zurückzusetzen. Seine Agenten, Unterhaltungen, Dateien und Erinnerungen werden sofort und endgültig gelöscht, und er beginnt neu wie ein neuer Workspace.",
    ],
    whyReset: (org) =>
      `Du erhältst diese E-Mail, weil über dein Konto das Zurücksetzen von ${org} auf ${brand.name} angefragt wurde.`,
    preheader: `Gib ihn in ${brand.name} ein, um zu bestätigen. Er gilt 10 Minuten lang.`,
    headline: "Dein Code",
    workspace: (org) => [
      "Gib diesen Code ein, um den Workspace ",
      { b: org },
      " zu löschen. Er ist sofort für alle schreibgeschützt und wird 7 Tage später endgültig gelöscht.",
    ],
    account: (email) => [
      "Gib diesen Code ein, um das ganze Konto ",
      { b: email },
      " zu löschen, nicht nur einen Workspace. Es wird sofort überall abgemeldet und 7 Tage später endgültig gelöscht, und Workspaces, in denen nur du bist, werden mit ihm geschlossen.",
    ],
    support: (address) => [
      "Er gilt 10 Minuten lang, und ohne ihn wird nichts gelöscht. Wenn du das nicht warst, gib ihn nicht weiter und schreib an ",
      { mail: address },
      ".",
    ],
    noSupport:
      "Er gilt 10 Minuten lang, und ohne ihn wird nichts gelöscht. Wenn du das nicht warst, gib ihn nicht weiter und sag den Leuten Bescheid, die diesen Server betreiben.",
    whyWorkspace: (org) =>
      `Du erhältst diese E-Mail, weil über dein Konto das Löschen von ${org} auf ${brand.name} angefragt wurde.`,
    whyAccount: `Du erhältst diese E-Mail, weil über dein Konto dessen Löschung auf ${brand.name} angefragt wurde.`,
    personal: {
      workspace: (org) => [
        "Gib diesen Code ein, um deinen Workspace ",
        { b: org },
        " zu löschen. Er ist sofort schreibgeschützt und wird 7 Tage später endgültig gelöscht.",
      ],
    },
  },
  signInCode: {
    subject: (code) => `${code} ist dein Code zum Anmelden bei ${brand.name}`,
    preheader: "Gib ihn auf der Anmeldeseite ein. Er gilt 10 Minuten lang.",
    headline: "Dein Anmeldecode",
    body: (email) => ["Gib diesen Code auf der Anmeldeseite ein, um dich beim Konto ", { b: email }, " anzumelden."],
    support: (address) => [
      "Er gilt 10 Minuten lang. Wenn du das nicht warst, gib ihn niemandem und schreib an ",
      { mail: address },
      ".",
    ],
    noSupport:
      "Er gilt 10 Minuten lang. Wenn du das nicht warst, gib ihn niemandem und sag den Leuten Bescheid, die diesen Server betreiben.",
    why: `Du erhältst diese E-Mail, weil jemand einen Code angefordert hat, um sich bei deinem ${brand.name}-Konto anzumelden.`,
  },
  emailChange: {
    code: {
      subject: (code) => `${code} ist dein Code zum Ändern deiner E-Mail-Adresse`,
      preheader: `Gib ihn in ${brand.name} ein, um zu bestätigen. Er gilt 10 Minuten lang.`,
      headline: "Dein Code",
      body: (email, newEmail) => [
        "Gib diesen Code ein, um die E-Mail-Adresse des Kontos ",
        { b: email },
        " in ",
        { b: newEmail },
        " zu ändern.",
      ],
      support: (address) => [
        "Er gilt 10 Minuten lang, und ohne ihn bleibt deine E-Mail-Adresse, wie sie ist. Wenn du das nicht warst, gib ihn nicht weiter und schreib an ",
        { mail: address },
        ".",
      ],
      noSupport:
        "Er gilt 10 Minuten lang, und ohne ihn bleibt deine E-Mail-Adresse, wie sie ist. Wenn du das nicht warst, gib ihn nicht weiter und sag den Leuten Bescheid, die diesen Server betreiben.",
      why: `Du erhältst diese E-Mail, weil über dein Konto eine neue E-Mail-Adresse auf ${brand.name} angefragt wurde.`,
    },
    link: {
      subject: `Bestätige deine neue E-Mail-Adresse für ${brand.name}`,
      preheader: "Ein Klick, und du meldest dich ab jetzt mit dieser Adresse an. Der Link gilt eine Stunde lang.",
      headline: "Bestätige deine neue E-Mail-Adresse",
      body: "Nur noch ein Schritt: Bestätige, dass diese Adresse dir gehört. Danach meldet sich dein Konto mit ihr an.",
      button: "Neue E-Mail-Adresse bestätigen",
      small: "Der Link gilt eine Stunde lang. Wenn du das nicht angefragt hast, kannst du diese E-Mail ignorieren.",
      why: `Du erhältst diese E-Mail, weil jemand diese Adresse für ein ${brand.name}-Konto verwenden möchte.`,
    },
    changed: {
      subject: `Die E-Mail-Adresse deines ${brand.name}-Kontos wurde geändert`,
      preheader: "Wenn du das nicht warst, kannst du diese Adresse 7 Tage lang zurückholen.",
      headline: "Deine E-Mail-Adresse wurde geändert",
      body: (email, newEmail) => ["Das Konto ", { b: email }, " meldet sich jetzt mit ", { b: newEmail }, " an."],
      notYou:
        "Das warst nicht du? Drück innerhalb von 7 Tagen auf den Button. Diese Adresse kommt zurück, alle Sitzungen werden abgemeldet, die KI-Apps getrennt, und Anmeldewege, die seitdem hinzugekommen sind, funktionieren nicht mehr. Auch das Passwort wird gelöscht: Mit „Passwort vergessen“ legst du das nächste fest.",
      button: "Das war ich nicht",
      small: "Wenn du das warst, musst du nichts tun.",
      why: `Du erhältst diese E-Mail, weil diese Adresse die E-Mail-Adresse eines ${brand.name}-Kontos war.`,
    },
  },
  deleting: {
    subject: (day) => `Ein Workspace, in dem du bist, wird am ${day} gelöscht`,
    preheader: "Er ist jetzt schreibgeschützt. Bis dahin kann ein Inhaber ihn noch wiederherstellen.",
    headline: "Ein Workspace wird gelöscht",
    body: (by, org, day, time) => [
      { b: by },
      " hat den Workspace ",
      { b: org },
      ` gelöscht. Er ist jetzt schreibgeschützt und wird am ${day} um ${time} endgültig entfernt.`,
    ],
    owner: "Doch anders überlegt? Stell ihn vorher wieder her.",
    button: "Workspace wiederherstellen",
    member: "Wenn das ein Fehler ist, bitte einen Inhaber, ihn wiederherzustellen.",
    why: (org) => `Du erhältst diese E-Mail, weil du in ${org} auf ${brand.name} bist.`,
    personal: {
      member: "Wenn das ein Fehler ist, bitte die Person, die ihn gelöscht hat, ihn wiederherzustellen.",
      why: () => `Du erhältst diese E-Mail, weil du in diesem Workspace auf ${brand.name} bist.`,
    },
  },
  restored: {
    subject: "Ein Workspace, in dem du bist, ist wieder da",
    preheader: "Ein Inhaber hat ihn wiederhergestellt. Er funktioniert wieder.",
    headline: "Der Workspace ist wieder da",
    body: (by, org) => [{ b: by }, " hat ", { b: org }, " wiederhergestellt. Er funktioniert wieder."],
    button: "Workspace öffnen",
    why: (org) => `Du erhältst diese E-Mail, weil du in ${org} auf ${brand.name} bist.`,
    personal: {
      why: () => `Du erhältst diese E-Mail, weil du in diesem Workspace auf ${brand.name} bist.`,
    },
  },
  appConnected: {
    subject: `Eine App wurde mit deinem ${brand.name}-Konto verbunden`,
    preheader: "Sie kann in einem Workspace in deinem Namen lesen und Agenten Aufgaben schicken.",
    headline: "Eine App wurde verbunden",
    body: (app, org) => [{ b: app }, " hat jetzt Zugriff auf dein Konto in ", { b: org }, "."],
    note: "Das warst nicht du? Trenne die Verbindung sofort und ändere dein Passwort.",
    button: "Verbundene Apps ansehen",
    why: (org) =>
      `Du erhältst diese E-Mail, weil eine App mit deinem Konto in ${org} auf ${brand.name} verbunden wurde.`,
    personal: {
      body: (app) => [{ b: app }, " hat jetzt Zugriff auf dein Konto in deinem persönlichen Workspace."],
      why: () =>
        `Du erhältst diese E-Mail, weil eine App mit deinem Konto in deinem persönlichen Workspace auf ${brand.name} verbunden wurde.`,
    },
  },
  accountDeleting: {
    subject: (day) => `Dein ${brand.name}-Konto wird am ${day} gelöscht`,
    preheader: "Du hast 7 Tage Zeit, es dir anders zu überlegen.",
    headline: "Dein Konto wird gelöscht",
    body: (email, day, time) => [
      "Wir löschen das Konto ",
      { b: email },
      ` am ${day} um ${time}. Es ist überall abgemeldet, und niemand erreicht dich hier, bis du zurück bist.`,
    ],
    closes: (count, names) => [
      plural("de", count, {
        one: "Der Workspace, in dem nur du warst, ist jetzt geschlossen und verschwindet am selben Tag: ",
        other: `Die ${count} Workspaces, in denen nur du warst, sind jetzt geschlossen und verschwinden am selben Tag: `,
      }),
      ...names,
      ".",
    ],
    undo: "Doch anders überlegt? Melde dich vor diesem Datum an und tippe auf Wiederherstellen.",
    button: "Anmelden und wiederherstellen",
    why: `Du erhältst diese E-Mail, weil diese Adresse ein Konto auf ${brand.name} hat.`,
  },
  accountDeleted: {
    subject: `Dein ${brand.name}-Konto wurde gelöscht`,
    preheader: "Es ist überall abgemeldet und kann sich nicht mehr anmelden.",
    headline: "Dein Konto wurde gelöscht",
    body: (email) => ["Wir haben das Konto ", { b: email }, " gelöscht."],
    closes: (count, day, names) => [
      plural("de", count, {
        one: `Der Workspace, in dem nur du warst, ist geschlossen und wird am ${day} endgültig gelöscht: `,
        other: `Die ${count} Workspaces, in denen nur du warst, sind geschlossen und werden am ${day} endgültig gelöscht: `,
      }),
      ...names,
      ".",
    ],
    support: (address) => ["Wenn du das nicht warst, schreib an ", { mail: address }, "."],
    noSupport: "Wenn du das nicht warst, sag den Leuten Bescheid, die diesen Server betreiben.",
    why: `Du erhältst diese E-Mail, weil diese Adresse ein Konto auf ${brand.name} hatte.`,
  },
  autonomy: {
    subject: (day, stalls, noise) => `Agenten am ${day}: ${stalls} Hänger, ${noise} Leerläufe`,
    preheader: "Wo Agenten hängen geblieben sind und wo sie umsonst gehandelt haben, verglichen mit den 7 Tagen davor.",
    headline: (day) => `Hänger und Leerlauf am ${day}`,
    body: "Alle aktiven Workspaces auf diesem Server, über den UTC-Tag. Nur Namen und Zahlen.",
    stalls: "Hänger",
    noise: "Leerlauf",
    metric: {
      mentionNoRun: "Erwähnungen, die niemanden geweckt haben",
      readOnly: "Ausführungen, die nur lesen konnten",
      promiseUnkept: "Mit offener Arbeit beendet",
      promiseIgnored: "Nach dem Anstupsen noch offen",
      handoffUnanswered: "Übergaben ohne Antwort in 30 Min.",
      limitStops: "Von einem Limit gestoppt",
      personUnanswered: "Personen ohne Antwort in 10 Min.",
      taskStartFailed: "Aufgaben, die beim Start scheiterten",
      noiseRuns: "Leerläufe",
      quietRuns: "Ohne ein Wort beendet",
      ackReplies: "Auf ein Danke oder ein Ok geantwortet",
      idleWakes: "Geweckt, ohne etwas zu tun",
      noiseTokens: "Ihre Tokens",
      noiseCostNanoUsd: "Ihre Kosten",
    },
    value: (today, average) => `${today} · 7-Tage-Schnitt ${average}`,
    topStalls: "Die meisten Hänger",
    topNoise: "Die meisten Leerläufe, mit ihren Kosten",
    none: "Kein Workspace.",
    table: (day) => `Die ganze Tabelle: bun run report:autonomy --day ${day}`,
    why: "Du erhältst diese E-Mail, weil diese Adresse auf diesem Server in OPS_REPORT_EMAIL steht. Sie kommt einmal am Tag.",
  },
  accountOpened: {
    subject: (plan) => `Mehr Leute können dein ${plan}-Konto nutzen`,
    preheader: (plan) => `Was sie damit tun, nutzt dein ${plan}-Abo und seine Limits.`,
    headline: "Jemand hat geändert, wer dein KI-Konto nutzen darf",
    body: (by, account, plan) => [
      { b: by },
      ` hat geändert, wer dein ${plan}-Konto `,
      { b: account },
      ` nutzen darf. Was sie damit tun, nutzt dein Abo und seine Limits.`,
    ],
    account: "Konto",
    by: "Geändert von",
    setting: "Berechtigung",
    use: "In Agenten nutzen",
    reply: "Allen antworten",
    was: "Vorher",
    now: "Jetzt",
    everyone: "Alle im Workspace",
    admins: "Du und Administratoren",
    onlyYou: "Nur du",
    agentOwner: "Nur der Besitzer des Agenten",
    note: "Zum Rückgängigmachen öffne das Konto unter KI und Nutzung und ändere seine Berechtigungen.",
    button: "KI-Konten öffnen",
    why: (org) =>
      `Du erhältst diese E-Mail, weil du dieses KI-Konto in ${org} verbunden hast und jemand anderes geändert hat, wer es nutzen darf.`,
    personal: {
      why: () =>
        "Du erhältst diese E-Mail, weil du dieses KI-Konto verbunden hast und jemand anderes geändert hat, wer es nutzen darf.",
    },
  },
  planOpened: {
    subject: (plan) => `Mehr Leute können über dein ${plan}-Abo mit deinem Agenten sprechen`,
    preheader: (plan) => `Ihre Unterhaltungen nutzen dein ${plan}-Abo und seine Limits.`,
    headline: "Mehr Leute können mit deinem Agenten sprechen",
    body: (by, agent, plan) => [
      { b: by },
      " hat mehr Leute mit ",
      { b: agent },
      ` sprechen lassen. Ihre Unterhaltungen nutzen dein ${plan}-Abo und seine Limits.`,
    ],
    agent: "Agent",
    by: "Geändert von",
    was: "Vorher",
    now: "Jetzt",
    everyone: "Alle im Workspace",
    onlyYou: "Nur du",
    you: "Du",
    note: "Zum Rückgängigmachen ändere Wer schreiben darf auf der Seite des Agenten.",
    button: "Ansehen, wer schreiben darf",
    why: (org) =>
      `Du erhältst diese E-Mail, weil einer deiner Agenten in ${org} mit deinem Abo denkt und jemand anderes geändert hat, wer mit ihm sprechen darf.`,
    personal: {
      why: () =>
        "Du erhältst diese E-Mail, weil einer deiner Agenten mit deinem Abo denkt und jemand anderes geändert hat, wer mit ihm sprechen darf.",
    },
  },
  planLent: {
    subject: (plan) => `Dein ${plan}-Abo denkt jetzt für einen anderen Agenten`,
    preheader: (plan) => `Seine Unterhaltungen nutzen dein ${plan}-Abo und seine Limits. Du kannst es zurücknehmen.`,
    headline: "Jemand hat dein Abo mit einem Agenten verbunden",
    body: (by, agent, plan) => [
      { b: by },
      ` hat dein ${plan}-Abo mit dem Agenten `,
      { b: agent },
      " verbunden. Seine Unterhaltungen nutzen dein Abo und seine Limits.",
    ],
    agent: "Agent",
    by: "Verbunden von",
    plan: "Abo",
    note: "Nimm es mit einem Klick in deinen Benachrichtigungen zurück, dann denkt der Agent nicht mehr mit deinem Abo.",
    button: "Benachrichtigungen öffnen",
    why: (org) => `Du erhältst diese E-Mail, weil jemand in ${org} dein Abo mit einem Agenten verbunden hat.`,
    personal: {
      why: () => "Du erhältst diese E-Mail, weil jemand in deinem Workspace dein Abo mit einem Agenten verbunden hat.",
    },
  },
  planWaiting: {
    subject: "Dein Team wartet",
    preheader: `Dein Workspace ist bereit. Zum Start fehlt ein ${brand.name}-Tarif.`,
    headline: "Dein Team wartet",
    body: (agents, channels, routines) => {
      const a = plural("de", agents, { one: `1 Agent`, other: `${agents} Agenten` });
      const c = plural("de", channels, { one: `1 Kanal`, other: `${channels} Kanäle` });
      const r = plural("de", routines, { one: `1 Routine`, other: `${routines} Routinen` });
      return routines > 0
        ? `${a}, ${c} und ${r} sind bereit. Zum Start fehlt ein ${brand.name}-Tarif.`
        : `${a} und ${c} sind bereit. Zum Start fehlt ein ${brand.name}-Tarif.`;
    },
    button: `${brand.name}-Tarife ansehen`,
    why: (org) =>
      `Du bekommst diese E-Mail, weil du ${org} auf ${brand.name} leitest. Wir senden nur zwei solche Hinweise.`,
    personal: {
      subject: "Deine Agenten warten",
      headline: "Deine Agenten warten",
      body: (agents, _channels, routines) => {
        const a = plural("de", agents, { one: `1 Agent`, other: `${agents} Agenten` });
        const r = plural("de", routines, { one: `1 Routine`, other: `${routines} Routinen` });
        return `Alles bereit: ${routines > 0 ? `${a} und ${r}` : a}. Es fehlt nur noch ein ${brand.name}-Tarif.`;
      },
      why: () =>
        `Du bekommst diese E-Mail, weil dieser Workspace auf ${brand.name} dir gehört. Wir senden nur zwei solche Hinweise.`,
    },
    picked: {
      first: {
        subject: "Dein erster Agent ist bereit und wartet auf dich",
        preheader: "Deine KI hat gefunden, wo du anfängst. Jetzt musst du nur noch einstellen.",
        headline: "Dein erster Agent ist bereit",
        body: (ai, agent, _feminine, role, today) => [
          ai ? `Dein ${ai} hat gefunden, wo du anfängst: ` : "Deine KI hat gefunden, wo du anfängst: ",
          { b: agent },
          ...(role ? [`, für ${role}`] : []),
          ...(today > 0
            ? [
                plural("de", today, {
                  one: ", mit 1 Ergebnis für heute",
                  other: `, mit ${today} Ergebnissen für heute`,
                }),
              ]
            : []),
          ". Jetzt musst du nur noch einstellen.",
        ],
        button: "Team einstellen",
        personal: { subject: "Dein erster Agent ist bereit und wartet auf dich", button: "Agenten einstellen" },
      },
      later: {
        subject: (today) =>
          today > 1
            ? `Die ersten ${today} Ergebnisse stehen noch aus`
            : today === 1
              ? "Das erste Ergebnis steht noch aus"
              : "Dein erster Agent hat noch nicht angefangen",
        preheader: "Heute eingestellt, heute an der Arbeit.",
        headline: (today) =>
          today > 1
            ? `Die ersten ${today} Ergebnisse stehen noch aus`
            : today === 1
              ? "Das erste Ergebnis steht noch aus"
              : "Dein erster Agent hat noch nicht angefangen",
        body: (agent, _feminine, today, org) =>
          today > 0
            ? ["Was ", { b: agent }, " am ersten Tag bei ", { b: org }, " liefert:"]
            : [{ b: agent }, " wartet noch auf den Tarif von ", { b: org }, ", um anzufangen."],
        start: (agent) => ["Stell heute ein, und ", { b: agent }, " fängt heute an."],
        button: "Team einstellen",
        personal: {
          body: (agent, _feminine, today) =>
            today > 0
              ? ["Was ", { b: agent }, " am ersten Tag liefert:"]
              : [{ b: agent }, " wartet noch auf deinen Tarif, um anzufangen."],
          button: "Agenten einstellen",
        },
      },
    },
  },
  githubLinked: {
    subject: `Ein GitHub-Konto wurde mit deinem ${brand.name}-Konto verknüpft`,
    preheader: "Warst du das nicht, kannst du es 7 Tage lang trennen.",
    headline: "Ein GitHub-Konto wurde verknüpft",
    body: (login, day, time) => [
      "Das GitHub-Konto ",
      { b: login },
      ` wurde am ${day} um ${time} mit deinem Konto verknüpft. Seine Kommentare auf GitHub wecken jetzt Agenten in deinem Namen.`,
    ],
    notYou:
      "Warst du das nicht? Drück den Button innerhalb von 7 Tagen. Das GitHub-Konto wird getrennt und jede Sitzung deines Kontos wird abgemeldet.",
    button: "Das war ich nicht",
    small: "Wenn du das warst, musst du nichts tun.",
    why: `Du erhältst diese E-Mail, weil ein GitHub-Konto mit deinem ${brand.name}-Konto verknüpft wurde.`,
  },
  surface: {
    linked: {
      subject: (surface) => `${surface} wurde mit deinem ${brand.name}-Konto verknüpft`,
      preheader: "Dein Assistent antwortet dir jetzt dort. Wenn du das nicht warst, heb die Verknüpfung auf.",
      headline: (surface) => `${surface} wurde verknüpft`,
      body: (surface, display, org) => [
        { b: display },
        ` auf ${surface} spricht jetzt mit deinem Assistenten in `,
        { b: org },
        ".",
      ],
      notYou:
        "Das warst nicht du? Heb die Verknüpfung auf. Nachrichten von dort erreichen dein Konto dann sofort nicht mehr.",
      button: "Verknüpfung aufheben",
      small:
        "Wenn du das warst, musst du nichts tun. Du kannst die Verknüpfung jederzeit in den Einstellungen aufheben.",
      why: (surface) => `Du erhältst diese E-Mail, weil ${surface} mit deinem ${brand.name}-Konto verknüpft wurde.`,
      picture: "Dein Assistent, jetzt auch auf deinem Handy",
    },
    unlinked: {
      subject: (surface) => `${surface} wurde von deinem ${brand.name}-Konto getrennt`,
      preheader: "Die Identität hat sich geändert. Verknüpfe es in den Einstellungen neu, wenn du das warst.",
      headline: (surface) => `${surface} wurde getrennt`,
      body: (surface, display) => [
        { b: display },
        ` auf ${surface} wurde getrennt, weil sich die Identität geändert hat.`,
      ],
      small: "Verknüpfe es in den Einstellungen neu, wenn du das warst.",
      why: (surface) => `Du erhältst diese E-Mail, weil ${surface} mit deinem ${brand.name}-Konto verknüpft war.`,
      picture: "Dein Assistent, nicht mehr auf deinem Handy",
    },
    request: {
      subject: (surface) => `Jemand möchte ${surface} mit deinem ${brand.name}-Konto verknüpfen`,
      preheader: "Bestätige es in der App nur, wenn du gerade selbst darum gebeten hast.",
      headline: (surface) => `${surface} mit deinem Konto verknüpfen?`,
      body: (surface, display) => [
        { b: display },
        ` auf ${surface} möchte in deinem Namen mit deinem Assistenten sprechen.`,
      ],
      onlyYou: (surface) =>
        `Bestätige nur, wenn du das bist und gerade auf ${surface} bist. Der Chat dort zeigt zwei Ziffern. Gib sie in der App ein, um zu verknüpfen.`,
      button: "App öffnen und bestätigen",
      small:
        "Die Anfrage gilt 10 Minuten, mit einem Versuch. Wenn du das nicht warst, ignoriere diese E-Mail. Nichts wird verknüpft.",
      why: (surface) =>
        `Du erhältst diese E-Mail, weil jemand auf ${surface} darum gebeten hat, dein ${brand.name}-Konto zu verknüpfen.`,
    },
    shared: {
      subject: (surface) => `Ein weiteres Konto wurde mit deinem ${surface} verknüpft`,
      preheader: "Deine Verknüpfung funktioniert wie bisher. Wenn du das nicht warst, heb deine auf.",
      headline: (surface) => `Ein weiteres Konto auf deinem ${surface}`,
      body: (surface, display) => [
        { b: display },
        ` auf ${surface} spricht mit deinem Assistenten und wurde gerade auch mit einem anderen ${brand.name}-Konto verknüpft. Wer von dort schreibt, wählt, mit welchem Konto gesprochen wird.`,
      ],
      notYou:
        "Das warst nicht du? Heb deine Verknüpfung auf. Nachrichten von dort erreichen dein Konto dann sofort nicht mehr.",
      button: "Meine Verknüpfung aufheben",
      small: "Wenn du das warst, musst du nichts tun. Deine Verknüpfung funktioniert wie bisher.",
      why: (surface) => `Du erhältst diese E-Mail, weil ${surface} mit deinem ${brand.name}-Konto verknüpft ist.`,
    },
    code: {
      preheader: "Gib ihn im Chat ein, um dein Konto zu erstellen. Er gilt 10 Minuten lang.",
      body: (surface, display) => [
        { b: display },
        ` auf ${surface} möchte mit dieser Adresse ein ${brand.name}-Konto erstellen. Wenn du das bist, gib diesen Code dort im Chat ein.`,
      ],
      onlyYou: "Das bist nicht du? Gib diesen Code niemandem. Wer ihn eingibt, bekommt ein Konto mit deiner Adresse.",
      small: "Er gilt 10 Minuten lang. Wenn du das nicht warst, ignoriere diese E-Mail. Es wird kein Konto erstellt.",
      why: (surface) =>
        `Du erhältst diese E-Mail, weil jemand auf ${surface} diese Adresse eingegeben hat, um ein ${brand.name}-Konto zu erstellen.`,
    },
    codeAccount: {
      preheader: "Gib ihn im Chat ein, um dein Konto zu verknüpfen. Er gilt 10 Minuten lang.",
      body: (surface, display) => [
        { b: display },
        ` auf ${surface} möchte in deinem Namen mit deinem Assistenten sprechen. Wenn du das bist, gib diesen Code im Chat dort ein. Dein Workspace wird angelegt und der Chat damit verknüpft.`,
      ],
      onlyYou:
        "Das bist nicht du? Gib diesen Code niemandem. Wer ihn eingibt, spricht in deinem Namen mit deinem Assistenten.",
      small: "Er gilt 10 Minuten lang. Wenn du das nicht warst, ignoriere diese E-Mail. Nichts wird verknüpft.",
      why: (surface) =>
        `Du erhältst diese E-Mail, weil jemand auf ${surface} darum gebeten hat, dein ${brand.name}-Konto zu verknüpfen.`,
    },
    unavailable: {
      subject: (surface) => `Dein Assistent kann auf ${surface} noch nicht mit dir sprechen`,
      preheader: "Nichts wurde verknüpft. Ein Admin deines Workspace kann das ändern.",
      headline: (surface) => `${surface} wurde nicht verknüpft`,
      body: (surface, display) => [
        { b: display },
        ` auf ${surface} möchte in deinem Namen mit deinem Assistenten sprechen. In deinen Workspaces ist der Assistent für dich nicht freigegeben, also wurde nichts verknüpft.`,
      ],
      askAdmin:
        "Um ihn zu nutzen, bitte einen Admin deines Workspace, den Assistenten mit dir sprechen zu lassen. Frag dann im Chat noch einmal.",
      button: `${brand.name} öffnen`,
      small: "Wenn du das nicht warst, ignoriere diese E-Mail.",
      why: (surface) =>
        `Du erhältst diese E-Mail, weil jemand auf ${surface} darum gebeten hat, dein ${brand.name}-Konto zu verknüpfen.`,
      picture: "Dein Assistent, noch nicht auf deinem Handy",
    },
  },
  supportReply: {
    subject: "Eine Antwort auf deine Hilfeanfrage",
    preheader: `Zu der Hilfe, um die du auf ${brand.name} gebeten hast.`,
    headline: "Eine Antwort auf deine Hilfeanfrage",
    answers: {
      received: "Wir haben deine Anfrage erhalten und sehen sie uns an.",
      need_more:
        "Wir brauchen mehr Angaben, um dir zu helfen: was du gemacht hast, was du erwartet hast und was stattdessen passiert ist.",
      resolved: "Was du gemeldet hast, ist behoben.",
      handed_over: "Eine Person hat deine Anfrage jetzt übernommen und antwortet dir.",
    },
    from: (host) =>
      host
        ? atHost(`Beantwortet von den Betreibern des ${brand.name}-Servers`, "auf", host)
        : `Beantwortet von ${brand.name}.`,
    ai: "Ein KI-Assistent hat diese Antwort geschrieben.",
    reply: (address) => ["Zum Antworten schreib an ", { mail: address }, "."],
    why: `Du erhältst diese E-Mail, weil du auf ${brand.name} um Hilfe gebeten hast.`,
  },
};
