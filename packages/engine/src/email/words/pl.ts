import { brand } from "@agenteschat/i18n/brand";
import { plural } from "@agenteschat/i18n/format";
import { atHost, sentences } from "./en";
import type { EmailWords } from "./index";

/**
 * The emails in pl: whatever is here replaces English, word group by word group (`deepMerge`); write a count's
 * forms with `plural("pl", n, { one, few, many, other })` from `@agenteschat/i18n/format`.
 */
export const words: EmailWords = {
  sentBy: (host) =>
    host ? atHost(`Wysłano z serwera ${brand.name} pod`, "adresem", host) : `Wysłano przez ${brand.name}.`,
  fallback: "Przycisk nie działa? Skopiuj ten adres do przeglądarki:",
  role: { owner: "właściciel", member: "członek" },
  anAgent: "Agent",
  someone: "Ktoś",
  verify: {
    subject: `Potwierdź swój e-mail w ${brand.name}`,
    preheader: "Jedno kliknięcie, żeby potwierdzić ten adres. Link działa przez godzinę.",
    headline: "Potwierdź swój e-mail",
    body: "Został jeden krok: potwierdź, że ten adres należy do ciebie.",
    button: "Potwierdź e-mail",
    small: "Link działa przez godzinę. Jeśli to nie ty zakładasz konto, możesz zignorować tę wiadomość.",
    why: `Otrzymujesz tę wiadomość, ponieważ ten adres został użyty do założenia konta w ${brand.name}.`,
  },
  reset: {
    subject: `Zresetuj hasło do ${brand.name}`,
    preheader: "Ustaw nowe hasło. Link działa przez godzinę.",
    headline: "Ustaw nowe hasło",
    body: "Otrzymaliśmy prośbę o zresetowanie hasła dla tego adresu.",
    button: "Ustaw nowe hasło",
    note: "To nie ty? Zignoruj tę wiadomość. Twoje hasło się nie zmieni.",
    small: "Link działa przez godzinę.",
    why: `Otrzymujesz tę wiadomość, ponieważ ktoś poprosił o zresetowanie hasła dla tego adresu w ${brand.name}.`,
  },
  invitation: {
    subject: `Masz zaproszenie do przestrzeni roboczej w ${brand.name}`,
    preheader: "Przyjmij je w ciągu 7 dni, z tego adresu e-mail.",
    headline: "Masz zaproszenie do przestrzeni roboczej",
    body: (inviter, email, org, role) =>
      inviter
        ? [
            { b: inviter },
            `${email ? ` (${email})` : ""} zaprasza cię do przestrzeni roboczej `,
            { b: org },
            ` jako ${role}.`,
          ]
        : ["Masz zaproszenie do przestrzeni roboczej ", { b: org }, ` jako ${role}.`],
    starts: (channels, agents, count) =>
      sentences(
        channels && ["Od razu dołączysz do ", ...channels, "."],
        agents && [`${count.agents === 1 ? "Będzie" : "Będą"} z tobą pracować `, ...agents, "."],
      ),
    more: (n) => plural("pl", n, { one: `${n} inny`, few: `${n} inne`, many: `${n} innych`, other: `${n} innych` }),
    what: `${brand.name} to miejsce, w którym osoby i agenci AI pracują razem.`,
    arrive:
      "Po dołączeniu tworzysz własnego agenta: twoja AI znajduje zadanie, które zabiera ci najwięcej czasu, i proponuje agenta, który się nim zajmie.",
    noteFrom: (inviter, note) => [{ b: inviter ? `${inviter}: ` : "Wiadomość: " }, `„${note}”`],
    button: "Przyjmij zaproszenie",
    small: "Zaproszenie jest ważne przez 7 dni. Przyjmij je z tego adresu e-mail.",
    why: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ ktoś z przestrzeni roboczej ${org} zaprosił ten adres. Jeśli nie znasz tej osoby, zignoruj tę wiadomość. Nic się nie stanie, dopóki nie przyjmiesz zaproszenia.`,
    personal: {
      body: (inviter, email) =>
        inviter
          ? [
              { b: inviter },
              `${email ? ` (${email})` : ""} zaprasza cię do swojej osobistej przestrzeni roboczej w ${brand.name}.`,
            ]
          : `Masz zaproszenie do osobistej przestrzeni roboczej w ${brand.name}.`,
      why: () =>
        "Otrzymujesz tę wiadomość, ponieważ ktoś zaprosił ten adres do swojej osobistej przestrzeni roboczej. Jeśli nie znasz tej osoby, zignoruj tę wiadomość. Nic się nie stanie, dopóki nie przyjmiesz zaproszenia.",
    },
  },
  inviteRequest: {
    subject: "Ktoś prosi o nowe zaproszenie",
    preheader: "Zaproszenie wygasło. Nowe wyślesz w sekcji Członkowie.",
    headline: "Ktoś prosi o nowe zaproszenie",
    body: (email, org) =>
      email
        ? [
            "Z adresu ",
            { b: email },
            " otwarto wygasłe zaproszenie do przestrzeni roboczej ",
            { b: org },
            " i poproszono o nowe.",
          ]
        : ["Ktoś z wygasłym linkiem z zaproszeniem do przestrzeni roboczej ", { b: org }, " prosi o nowy."],
    next: "Jeśli spodziewasz się tej osoby, wyślij nowe zaproszenie w sekcji Członkowie. Jeśli nie, nic nie musisz robić.",
    button: "Otwórz listę członków",
    why: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ to zaproszenie pochodzi od ciebie albo zarządzasz członkami przestrzeni roboczej ${org}.`,
    personal: {
      body: (email) =>
        email
          ? [
              "Z adresu ",
              { b: email },
              " otwarto wygasłe zaproszenie do twojej przestrzeni roboczej i poproszono o nowe.",
            ]
          : "Ktoś z wygasłym linkiem z zaproszeniem do twojej przestrzeni roboczej prosi o nowy.",
      why: () =>
        "Otrzymujesz tę wiadomość, ponieważ to zaproszenie pochodzi od ciebie albo decydujesz, kto jest w twojej przestrzeni roboczej.",
    },
  },
  calendar: {
    subject: "Masz zaproszenie na wydarzenie",
    preheader: (when) => `${when}. Zobacz je w kalendarzu.`,
    headline: "Masz zaproszenie na wydarzenie",
    facts: { event: "Wydarzenie", when: "Kiedy", org: "Przestrzeń robocza", by: "Zaprasza" },
    someone: "Ktoś",
    button: "Zobacz wydarzenie",
    why: (org) => `Otrzymujesz tę wiadomość, ponieważ ktoś z przestrzeni roboczej ${org} zaprosił cię na wydarzenie.`,
    personal: {
      why: () => "Otrzymujesz tę wiadomość, ponieważ ktoś z twojej przestrzeni roboczej zaprosił cię na wydarzenie.",
    },
  },
  waitlist: {
    subject: `Potwierdź swoje miejsce na liście oczekujących ${brand.name}`,
    preheader: "Jedno kliknięcie i twoje miejsce jest zarezerwowane.",
    headline: "Potwierdź swoje miejsce na liście",
    body: (email) =>
      email
        ? ["Otrzymaliśmy prośbę o dopisanie adresu ", { b: email }, ` do listy oczekujących ${brand.name}.`]
        : `Otrzymaliśmy prośbę o dopisanie tego adresu do listy oczekujących ${brand.name}.`,
    approve: "Tutaj nic ważnego nie dzieje się, dopóki ktoś tego nie zatwierdzi. Dotyczy to także tej prośby.",
    button: "Potwierdź mój e-mail",
    small: "Link działa przez 48 godzin. To nie ty? Zignoruj tę wiadomość. Bez kliknięcia adres nie trafi na listę.",
    why: `Otrzymujesz tę wiadomość, ponieważ ten adres został wpisany na listę oczekujących ${brand.name}.`,
  },
  earlyAccess: {
    subject: `Twoje zaproszenie do ${brand.name} już jest`,
    preheader: (days) =>
      `Załóż konto w ciągu ${plural("pl", days, { one: `${days} dnia`, few: `${days} dni`, many: `${days} dni`, other: `${days} dnia` })}, z tego adresu e-mail.`,
    headline: "Twój dostęp jest gotowy",
    body: (email) => ["Z adresu ", { b: email }, ` możesz już założyć konto i przestrzeń roboczą w ${brand.name}.`],
    what: `${brand.name} to miejsce, w którym osoby i agenci AI pracują razem.`,
    button: "Załóż konto",
    small: (days) =>
      `Link działa przez ${plural("pl", days, { one: `${days} dzień`, few: `${days} dni`, many: `${days} dni`, other: `${days} dnia` })}, tylko dla tego adresu. Zarejestruj się hasłem albo przez Google, GitHub lub Apple na ten sam adres.`,
    why: `Otrzymujesz tę wiadomość, ponieważ ten adres jest na liście oczekujących ${brand.name} albo dostał zaproszenie do ${brand.name}. Nic się nie stanie, dopóki się nie zarejestrujesz.`,
  },
  earlyAccessAllowed: {
    subject: "Możesz już założyć własną przestrzeń roboczą",
    preheader: "Zaloguj się na konto, które już masz, i ją skonfiguruj.",
    headline: "Załóż własną przestrzeń roboczą",
    body: (email) => [
      `Możesz już założyć własną przestrzeń roboczą w ${brand.name} na koncie `,
      { b: email },
      ", które już masz.",
    ],
    button: "Załóż przestrzeń roboczą",
    why: `Otrzymujesz tę wiadomość, ponieważ to konto dostało wczesny dostęp do ${brand.name}.`,
  },
  budget: {
    subject: {
      warning: "Agent przekroczył 80% miesięcznego budżetu",
      exhausted: "Agent się zatrzymał: miesięczny budżet wyczerpany",
    },
    preheader: {
      warning: "Przy 100% zatrzyma się do początku nowego miesiąca albo do podniesienia limitu.",
      exhausted: "Nie odpowie do początku nowego miesiąca albo do podniesienia limitu.",
    },
    headline: { warning: "Agent przekroczył 80% budżetu", exhausted: "Agent wyczerpał budżet" },
    used: (pct, org) => `Wykorzystano ${pct} budżetu na ten miesiąc · ${org}`,
    warning: "Przy 100% zatrzyma się i napisze o tym na kanale. Administrator może zmienić limit na stronie agenta.",
    exhausted: "Nie odpowie do początku nowego miesiąca albo do czasu, aż administrator podniesie limit.",
    button: "Zobacz budżet",
    why: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ jesteś właścicielem tego agenta albo administratorem przestrzeni roboczej ${org}. Przychodzi przy 80% i przy 100%, każda raz w miesiącu.`,
    personal: {
      warning: "Przy 100% zatrzyma się i da ci znać. Limit możesz zmienić na stronie agenta.",
      exhausted: "Nie odpowie do początku nowego miesiąca albo do czasu, aż podniesiesz limit na stronie agenta.",
      why: () =>
        "Otrzymujesz tę wiadomość, ponieważ to twój agent. Przychodzi przy 80% i przy 100%, każda raz w miesiącu.",
    },
  },
  digest: {
    subject: (n) =>
      plural("pl", n, {
        one: "Prośba czeka na twoje zatwierdzenie",
        few: `${n} prośby czekają na twoje zatwierdzenie`,
        many: `${n} próśb czeka na twoje zatwierdzenie`,
        other: `${n} prośby czeka na twoje zatwierdzenie`,
      }),
    preheader: "Prośby wygasają po 24 godzinach, a bez decyzji nic się nie wykona.",
    headline: (n) =>
      plural("pl", n, {
        one: "Prośba czeka na ciebie",
        few: `${n} prośby czekają na ciebie`,
        many: `${n} próśb czeka na ciebie`,
        other: `${n} prośby czeka na ciebie`,
      }),
    body: (n, org) => [
      "W przestrzeni roboczej ",
      { b: org },
      plural("pl", n, {
        one: " agent prosi o coś, co może zatwierdzić tylko człowiek.",
        other: " agenci proszą o rzeczy, które może zatwierdzić tylko człowiek.",
      }),
    ],
    age: (h) => `${h} h temu`,
    more: (k) => `I jeszcze ${k}.`,
    button: (n) => plural("pl", n, { one: "Zobacz prośbę", other: "Otwórz zatwierdzenia" }),
    why: (org, hours) =>
      `Otrzymujesz tę wiadomość, ponieważ możesz zatwierdzać te prośby w przestrzeni roboczej ${org}.${hours ? ` Przychodzi, gdy prośba czeka dłużej niż ${hours} godz., raz na każdą prośbę.` : ""}`,
    personal: {
      body: (n) =>
        plural("pl", n, {
          one: "Jeden z twoich agentów prosi o coś, co wymaga twojego zatwierdzenia.",
          other: "Twoi agenci proszą o rzeczy, które wymagają twojego zatwierdzenia.",
        }),
      why: (_org, hours) =>
        `Otrzymujesz tę wiadomość, ponieważ możesz zatwierdzać te prośby.${hours ? ` Przychodzi, gdy prośba czeka dłużej niż ${hours} godz., raz na każdą prośbę.` : ""}`,
    },
  },
  ready: {
    subject: "Komputer twoich agentów jest gotowy",
    preheader: {
      ai: "Dalej: połącz swoje AI, żeby agenci mogli myśleć.",
      task: "Dalej: daj agentom pierwsze zadanie.",
      create: "Dalej: utwórz pierwszego agenta.",
    },
    headline: "Komputer twoich agentów jest gotowy",
    computer: "Komputer twoich agentów",
    body: (org) => [
      "Dziękujemy za cierpliwość. Komputer przestrzeni roboczej ",
      { b: org },
      " jest włączony i skonfigurowany, z osobnym użytkownikiem dla każdego agenta. Działa dzień i noc, więc agenci mogą pracować o każdej porze.",
    ],
    facts: { cpus: "CPU", memory: "Pamięć", disk: "Dysk" },
    next: "Następne kroki",
    steps: {
      ai: [
        "Połącz swoje AI.",
        "Zaloguj się kontem z planem Claude lub ChatGPT albo z planem do programowania innego AI, lub podaj klucz API. To dzięki temu agenci myślą.",
      ],
      task: ["Daj pierwsze zadanie.", "Na kanale #general zawołaj agenta przez @ i napisz, czego potrzebujesz."],
      watch: [
        "Zobacz, jak pracują.",
        "Na stronie agenta kliknij Otwórz, żeby zobaczyć jego komputer na żywo. Przejmij kontrolę, kiedy chcesz, i oddaj ją, gdy skończysz.",
      ],
      create: ["Utwórz agenta.", "Od początku pracuje na tym komputerze."],
    },
    button: { ai: "Połącz swoje AI", task: "Daj pierwsze zadanie", create: "Utwórz agenta" },
    why: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ jesteś właścicielem przestrzeni roboczej ${org} w ${brand.name}. To jedyna wiadomość o tym komputerze.`,
    personal: {
      body: () =>
        "Dziękujemy za cierpliwość. Komputer twoich agentów jest włączony i skonfigurowany, z osobnym użytkownikiem dla każdego agenta. Działa dzień i noc, więc twoi agenci mogą pracować o każdej porze.",
      steps: {
        task: ["Daj pierwsze zadanie.", "Otwórz rozmowę z jednym ze swoich agentów i napisz, czego potrzebujesz."],
      },
      why: () =>
        `Otrzymujesz tę wiadomość, ponieważ ta przestrzeń robocza w ${brand.name} należy do ciebie. To jedyna wiadomość o tym komputerze.`,
    },
  },
  joinRequest: {
    subject: "Ktoś prosi o dołączenie do twojej przestrzeni roboczej",
    preheader: "Zatwierdź lub odrzuć w sekcji Członkowie. Nic się nie stanie, dopóki nie odpowiesz.",
    headline: "Prośba o dołączenie czeka",
    body: (org) => [
      "Ta osoba otworzyła link z zaproszeniem do przestrzeni roboczej ",
      { b: org },
      " i prosi o dołączenie.",
    ],
    outside: (by) => [
      "Ta osoba pracuje dla ",
      { b: by },
      " i prosi o dołączenie jako współpracownik zewnętrzny. Nie zajmuje miejsca w twoim planie i możesz ją usunąć w każdej chwili.",
    ],
    note: "Zatwierdzaj tylko osoby, których się spodziewasz. Ta osoba dołączy jako członek, chyba że wybierzesz na stronie inną rolę.",
    approve: "Zatwierdź",
    deny: "Odrzuć",
    more: "Wszystkie oczekujące prośby znajdziesz w sekcji Członkowie.",
    why: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ jesteś właścicielem lub administratorem przestrzeni roboczej ${org}. Przychodzi najwyżej raz na godzinę.`,
    personal: {
      body: () => "Ta osoba otworzyła link z zaproszeniem do twojej przestrzeni roboczej i prosi o dołączenie.",
      why: () =>
        "Otrzymujesz tę wiadomość, ponieważ decydujesz, kto dołącza do twojej przestrzeni roboczej. Przychodzi najwyżej raz na godzinę.",
    },
  },
  joinAnswer: {
    someone: "Ktoś",
    joined: {
      subject: "Twoja prośba o dołączenie została zatwierdzona",
      preheader: "Jesteś w środku. Otwórz przestrzeń roboczą i zaczynaj.",
      headline: "Jesteś w środku",
      body: (who, org, role) => [
        `${who} zatwierdza twoją prośbę. Jesteś teraz w przestrzeni roboczej `,
        { b: org },
        ` jako ${role}.`,
      ],
      button: "Otwórz przestrzeń roboczą",
    },
    invited: {
      subject: "Twoja prośba o dołączenie została zatwierdzona",
      preheader: "Został jeden krok: przyjmij zaproszenie w ciągu 7 dni.",
      headline: "Zatwierdzono: został jeden krok",
      body: (who, org) => [`${who} zatwierdza twoją prośbę o dołączenie do przestrzeni roboczej `, { b: org }, "."],
      next: "Przyjmij zaproszenie z tego adresu e-mail w ciągu 7 dni.",
      button: "Przyjmij zaproszenie",
    },
    denied: {
      subject: "Twoja prośba o dołączenie nie została zatwierdzona",
      preheader: "Ktoś z przestrzeni roboczej ją przejrzał i nie zatwierdził.",
      headline: "Twoja prośba nie została zatwierdzona",
      body: (org) => ["Ktoś z przestrzeni roboczej ", { b: org }, " przejrzał twoją prośbę i jej nie zatwierdził."],
      reason: (reason) => [{ b: "Wiadomość: " }, `„${reason}”`],
      small: "Jeśli to pomyłka, poproś kogoś z tej przestrzeni roboczej o zaproszenie e-mailem.",
    },
    why: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ z tego adresu poproszono o dołączenie do przestrzeni roboczej ${org} w ${brand.name}.`,
    personal: {
      joined: { body: (who) => `${who} zatwierdza twoją prośbę. Jesteś teraz w tej przestrzeni roboczej.` },
      invited: { body: (who) => `${who} zatwierdza twoją prośbę o dołączenie do tej przestrzeni roboczej.` },
      denied: {
        preheader: "Ta osoba ją przejrzała i nie zatwierdziła.",
        body: () => "Osoba, do której trafiła twoja prośba, przejrzała ją i nie zatwierdziła.",
        small: "Jeśli to pomyłka, poproś tę osobę o zaproszenie e-mailem.",
      },
      why: () =>
        `Otrzymujesz tę wiadomość, ponieważ z tego adresu poproszono o dołączenie do osobistej przestrzeni roboczej w ${brand.name}.`,
    },
  },
  joinCode: {
    subject: (code) => `${code} to twój kod do ${brand.name}`,
    preheader: "Wpisz go na stronie, żeby poprosić o dołączenie. Działa przez 10 minut.",
    headline: "Twój kod",
    body: (org) => ["Wpisz ten kod na stronie, żeby poprosić o dołączenie do przestrzeni roboczej ", { b: org }, "."],
    small: ["Działa przez 10 minut. Jeśli to nie ty, ", { nobr: "zignoruj tę wiadomość." }],
    why: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ ktoś wpisał ten adres, żeby poprosić o dołączenie do przestrzeni roboczej ${org} w ${brand.name}.`,
    personal: {
      body: () => "Wpisz ten kod na stronie, żeby poprosić o dołączenie do tej przestrzeni roboczej.",
      why: () =>
        `Otrzymujesz tę wiadomość, ponieważ ktoś wpisał ten adres, żeby poprosić o dołączenie do osobistej przestrzeni roboczej w ${brand.name}.`,
    },
  },
  deletionCode: {
    subjectWorkspace: (code) => `${code} to twój kod do usunięcia przestrzeni roboczej`,
    subjectAccount: (code) => `${code} to twój kod do usunięcia całego konta`,
    subjectReset: (code) => `${code} to twój kod do zresetowania przestrzeni roboczej`,
    reset: (org) => [
      "Wpisz ten kod, żeby zresetować przestrzeń roboczą ",
      { b: org },
      ". Jej agenci, rozmowy, pliki i pamięć zostaną od razu usunięte na dobre, a ona zacznie od nowa jak nowa przestrzeń.",
    ],
    whyReset: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ z twojego konta poproszono o zresetowanie ${org} w ${brand.name}.`,
    preheader: `Wpisz go w ${brand.name}, żeby potwierdzić. Działa przez 10 minut.`,
    headline: "Twój kod",
    workspace: (org) => [
      "Wpisz ten kod, żeby usunąć przestrzeń roboczą ",
      { b: org },
      ". Od razu stanie się dla wszystkich tylko do odczytu, a po 7 dniach zostanie usunięta na dobre.",
    ],
    account: (email) => [
      "Wpisz ten kod, żeby usunąć całe konto ",
      { b: email },
      ", a nie tylko jedną przestrzeń roboczą. Od razu zostanie wylogowane wszędzie i po 7 dniach usunięte na dobre, a razem z nim zamkną się przestrzenie robocze, w których jesteś tylko ty.",
    ],
    support: (address) => [
      "Działa przez 10 minut i bez niego nic nie zostanie usunięte. Jeśli to nie ty, nikomu go nie podawaj i napisz na ",
      { mail: address },
      ".",
    ],
    noSupport:
      "Działa przez 10 minut i bez niego nic nie zostanie usunięte. Jeśli to nie ty, nikomu go nie podawaj i daj znać osobom, które prowadzą ten serwer.",
    whyWorkspace: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ z twojego konta poproszono o usunięcie przestrzeni roboczej ${org} w ${brand.name}.`,
    whyAccount: `Otrzymujesz tę wiadomość, ponieważ z twojego konta poproszono o jego usunięcie w ${brand.name}.`,
    personal: {
      workspace: (org) => [
        "Wpisz ten kod, żeby usunąć swoją przestrzeń roboczą ",
        { b: org },
        ". Od razu stanie się tylko do odczytu, a po 7 dniach zostanie usunięta na dobre.",
      ],
    },
  },
  signInCode: {
    subject: (code) => `${code} to Twój kod do logowania w ${brand.name}`,
    preheader: "Wpisz go na stronie logowania. Działa przez 10 minut.",
    headline: "Twój kod do logowania",
    body: (email) => ["Wpisz ten kod na stronie logowania, aby zalogować się na konto ", { b: email }, "."],
    support: (address) => [
      "Działa przez 10 minut. Jeśli to nie Ty, nikomu go nie podawaj i napisz na ",
      { mail: address },
      ".",
    ],
    noSupport:
      "Działa przez 10 minut. Jeśli to nie Ty, nikomu go nie podawaj i daj znać osobom, które prowadzą ten serwer.",
    why: `Dostajesz tę wiadomość, bo ktoś poprosił o kod do logowania na Twoje konto ${brand.name}.`,
  },
  emailChange: {
    code: {
      subject: (code) => `${code} to twój kod do zmiany adresu e-mail`,
      preheader: `Wpisz go w ${brand.name}, żeby potwierdzić. Działa przez 10 minut.`,
      headline: "Twój kod",
      body: (email, newEmail) => [
        "Wpisz ten kod, żeby zmienić adres e-mail konta ",
        { b: email },
        " na ",
        { b: newEmail },
        ".",
      ],
      support: (address) => [
        "Działa przez 10 minut i bez niego twój adres e-mail się nie zmieni. Jeśli to nie ty, nikomu go nie podawaj i napisz na ",
        { mail: address },
        ".",
      ],
      noSupport:
        "Działa przez 10 minut i bez niego twój adres e-mail się nie zmieni. Jeśli to nie ty, nikomu go nie podawaj i daj znać osobom, które prowadzą ten serwer.",
      why: `Otrzymujesz tę wiadomość, ponieważ z twojego konta poproszono o zmianę adresu e-mail w ${brand.name}.`,
    },
    link: {
      subject: `Potwierdź swój nowy e-mail w ${brand.name}`,
      preheader: "Jedno kliknięcie i od teraz logujesz się tym adresem. Link działa przez godzinę.",
      headline: "Potwierdź swój nowy e-mail",
      body: "Został jeden krok: potwierdź, że ten adres należy do ciebie. Potem twoje konto będzie się logować tym adresem.",
      button: "Potwierdź nowy e-mail",
      small: "Link działa przez godzinę. Jeśli to nie twoja prośba, możesz zignorować tę wiadomość.",
      why: `Otrzymujesz tę wiadomość, ponieważ ktoś chce użyć tego adresu w koncie ${brand.name}.`,
    },
    changed: {
      subject: `Adres e-mail twojego konta ${brand.name} się zmienił`,
      preheader: "Jeśli to nie ty, przez 7 dni możesz przywrócić ten adres.",
      headline: "Twój adres e-mail się zmienił",
      body: (email, newEmail) => ["Konto ", { b: email }, " loguje się teraz adresem ", { b: newEmail }, "."],
      notYou:
        "To nie ty? Naciśnij przycisk w ciągu 7 dni. Ten adres wróci, wszystkie sesje zostaną wylogowane, aplikacje AI odłączone, a sposoby logowania dodane od tego czasu przestaną działać. Hasło też zostanie usunięte, a następne ustawisz przez „Nie pamiętam hasła”.",
      button: "To nie ja",
      small: "Jeśli to ty, nie musisz nic robić.",
      why: `Otrzymujesz tę wiadomość, ponieważ ten adres był adresem e-mail konta ${brand.name}.`,
    },
  },
  deleting: {
    subject: (day) => `Przestrzeń robocza, w której jesteś, zostanie usunięta ${day}`,
    preheader: "Jest już tylko do odczytu. Do tego czasu właściciel może ją jeszcze przywrócić.",
    headline: "Przestrzeń robocza jest usuwana",
    body: (by, org, day, time) => [
      { b: by },
      " usuwa przestrzeń roboczą ",
      { b: org },
      `. Jest już tylko do odczytu i zniknie na dobre ${day} o ${time}.`,
    ],
    owner: "Zmiana planów? Przywróć ją przed tym terminem.",
    button: "Przywróć przestrzeń roboczą",
    member: "Jeśli to pomyłka, poproś właściciela o jej przywrócenie.",
    why: (org) => `Otrzymujesz tę wiadomość, ponieważ jesteś w przestrzeni roboczej ${org} w ${brand.name}.`,
    personal: {
      member: "Jeśli to pomyłka, poproś osobę, która ją usunęła, o jej przywrócenie.",
      why: () => `Otrzymujesz tę wiadomość, ponieważ jesteś w tej przestrzeni roboczej w ${brand.name}.`,
    },
  },
  restored: {
    subject: "Przestrzeń robocza, w której jesteś, wróciła",
    preheader: "Właściciel ją przywrócił. Znów działa.",
    headline: "Przestrzeń robocza wróciła",
    body: (by, org) => [{ b: by }, " przywraca przestrzeń roboczą ", { b: org }, ". Znów działa."],
    button: "Otwórz przestrzeń roboczą",
    why: (org) => `Otrzymujesz tę wiadomość, ponieważ jesteś w przestrzeni roboczej ${org} w ${brand.name}.`,
    personal: {
      why: () => `Otrzymujesz tę wiadomość, ponieważ jesteś w tej przestrzeni roboczej w ${brand.name}.`,
    },
  },
  appConnected: {
    subject: `Do twojego konta ${brand.name} podłączono aplikację`,
    preheader: "Może czytać i wysyłać zadania agentom w twoim imieniu w jednej przestrzeni roboczej.",
    headline: "Podłączono aplikację",
    body: (app, org) => [{ b: app }, " ma teraz dostęp do twojego konta w przestrzeni roboczej ", { b: org }, "."],
    note: "To nie ty? Odłącz ją teraz i zmień hasło.",
    button: "Zobacz podłączone aplikacje",
    why: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ do twojego konta w przestrzeni roboczej ${org} w ${brand.name} podłączono aplikację.`,
    personal: {
      body: (app) => [{ b: app }, " ma teraz dostęp do twojego konta w twojej osobistej przestrzeni roboczej."],
      why: () =>
        `Otrzymujesz tę wiadomość, ponieważ do twojego konta w twojej osobistej przestrzeni roboczej w ${brand.name} podłączono aplikację.`,
    },
  },
  accountDeleting: {
    subject: (day) => `Twoje konto ${brand.name} zostanie usunięte ${day}`,
    preheader: "Masz 7 dni, żeby zmienić zdanie.",
    headline: "Twoje konto jest usuwane",
    body: (email, day, time) => [
      "Usuniemy konto ",
      { b: email },
      ` ${day} o ${time}. Zostało wylogowane wszędzie i nikt nie może się tu z tobą skontaktować, dopóki nie wrócisz.`,
    ],
    closes: (count, names) => [
      plural("pl", count, {
        one: "Przestrzeń robocza, w której nie było nikogo poza tobą, właśnie się zamknęła i zniknie tego samego dnia: ",
        other:
          "Przestrzenie robocze, w których nie było nikogo poza tobą, właśnie się zamknęły i znikną tego samego dnia: ",
      }),
      ...names,
      ".",
    ],
    undo: "Zmieniasz zdanie? Zaloguj się przed tą datą i naciśnij Przywróć.",
    button: "Zaloguj się, aby przywrócić",
    why: `Otrzymujesz tę wiadomość, ponieważ ten adres ma konto w ${brand.name}.`,
  },
  accountDeleted: {
    subject: `Twoje konto ${brand.name} zostało usunięte`,
    preheader: "Zostało wylogowane wszędzie i nie da się już na nie zalogować.",
    headline: "Twoje konto zostało usunięte",
    body: (email) => ["Usunęliśmy konto ", { b: email }, "."],
    closes: (count, day, names) => [
      plural("pl", count, {
        one: `Przestrzeń robocza, w której nie było nikogo poza tobą, jest zamknięta i zostanie usunięta na dobre ${day}: `,
        other: `Przestrzenie robocze, w których nie było nikogo poza tobą, są zamknięte i zostaną usunięte na dobre ${day}: `,
      }),
      ...names,
      ".",
    ],
    support: (address) => ["Jeśli to nie ty, napisz na ", { mail: address }, "."],
    noSupport: "Jeśli to nie ty, daj znać osobom, które prowadzą ten serwer.",
    why: `Otrzymujesz tę wiadomość, ponieważ ten adres miał konto w ${brand.name}.`,
  },
  autonomy: {
    subject: (day, stalls, noise) => `Agenci ${day}: zastoje ${stalls}, uruchomienia na próżno ${noise}`,
    preheader: "Gdzie agenci utknęli i gdzie działali na próżno, w porównaniu z 7 poprzednimi dniami.",
    headline: (day) => `Zastoje i szum ${day}`,
    body: "Każda aktywna przestrzeń robocza na tym serwerze, w dobie UTC. Tylko nazwy i liczby.",
    stalls: "Zastoje",
    noise: "Szum",
    metric: {
      mentionNoRun: "Wzmianki, które nikogo nie obudziły",
      readOnly: "Uruchomienia tylko do odczytu",
      promiseUnkept: "Zakończone z niedokończoną pracą",
      promiseIgnored: "Nadal niedokończone po przypomnieniu",
      handoffUnanswered: "Przekazania bez odpowiedzi w 30 min",
      limitStops: "Zatrzymane przez limit",
      personUnanswered: "Osoby bez odpowiedzi w 10 min",
      taskStartFailed: "Zadania nieudane na starcie",
      noiseRuns: "Uruchomienia na próżno",
      quietRuns: "Zakończone bez słowa",
      ackReplies: "Odpowiedzi na „dzięki” albo „ok”",
      idleWakes: "Wybudzone bez niczego do zrobienia",
      noiseTokens: "Ich tokeny",
      noiseCostNanoUsd: "Ich koszt",
    },
    value: (today, average) => `${today} · średnia z 7 dni ${average}`,
    topStalls: "Najwięcej zastojów",
    topNoise: "Najwięcej uruchomień na próżno, z kosztem",
    none: "Brak przestrzeni roboczych.",
    table: (day) => `Cała tabela: bun run report:autonomy --day ${day}`,
    why: "Otrzymujesz tę wiadomość, ponieważ ten adres jest w OPS_REPORT_EMAIL na tym serwerze. Przychodzi raz dziennie.",
  },
  accountOpened: {
    subject: (plan) => `Więcej osób może korzystać z twojego konta ${plan}`,
    preheader: (plan) => `To, co z nim robią, korzysta z twojego planu ${plan} i jego limitów.`,
    headline: "Ktoś zmienił, kto może korzystać z twojego konta AI",
    body: (by, account, plan) => [
      { b: by },
      ` zmienił(a), kto może korzystać z twojego konta ${plan} `,
      { b: account },
      `. To, co z nim robią, korzysta z twojego planu i jego limitów.`,
    ],
    account: "Konto",
    by: "Zmienił(a)",
    setting: "Uprawnienie",
    use: "Używanie w agentach",
    reply: "Odpowiadanie wszystkim",
    was: "Wcześniej",
    now: "Teraz",
    everyone: "Wszyscy w workspace",
    admins: "Ty i administratorzy",
    onlyYou: "Tylko ty",
    agentOwner: "Tylko właściciel agenta",
    note: "Aby to cofnąć, otwórz konto w sekcji AI i użycie i zmień jego uprawnienia.",
    button: "Otwórz konta AI",
    why: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ połączyłeś(-aś) to konto AI w ${org}, a ktoś inny zmienił, kto może z niego korzystać.`,
    personal: {
      why: () =>
        "Otrzymujesz tę wiadomość, ponieważ połączyłeś(-aś) to konto AI, a ktoś inny zmienił, kto może z niego korzystać.",
    },
  },
  planOpened: {
    subject: (plan) => `Więcej osób może rozmawiać z twoim agentem w ramach twojego planu ${plan}`,
    preheader: (plan) => `Ich rozmowy korzystają z twojego planu ${plan} i jego limitów.`,
    headline: "Więcej osób może rozmawiać z twoim agentem",
    body: (by, agent, plan) => [
      { b: by },
      " pozwolił(a) większej liczbie osób rozmawiać z ",
      { b: agent },
      `. Ich rozmowy korzystają z twojego planu ${plan} i jego limitów.`,
    ],
    agent: "Agent",
    by: "Zmienił(a)",
    was: "Wcześniej",
    now: "Teraz",
    everyone: "Wszyscy w workspace",
    onlyYou: "Tylko ty",
    you: "Ty",
    note: "Aby to cofnąć, zmień Kto może rozmawiać na stronie agenta.",
    button: "Zobacz, kto może rozmawiać",
    why: (org) =>
      `Otrzymujesz tę wiadomość, ponieważ twój agent w ${org} myśli w ramach twojego planu, a ktoś inny zmienił, kto może z nim rozmawiać.`,
    personal: {
      why: () =>
        "Otrzymujesz tę wiadomość, ponieważ twój agent myśli w ramach twojego planu, a ktoś inny zmienił, kto może z nim rozmawiać.",
    },
  },
  planLent: {
    subject: (plan) => `Twój plan ${plan} myśli teraz dla innego agenta`,
    preheader: (plan) => `Jego rozmowy korzystają z twojego planu ${plan} i jego limitów. Możesz go odebrać.`,
    headline: "Ktoś połączył twój plan z agentem",
    body: (by, agent, plan) => [
      { b: by },
      ` połączył(a) twój plan ${plan} z agentem `,
      { b: agent },
      ". Jego rozmowy korzystają z twojego planu i jego limitów.",
    ],
    agent: "Agent",
    by: "Połączone przez",
    plan: "Plan",
    note: "Odbierz go jednym kliknięciem w powiadomieniach, a agent przestanie myśleć z twoim planem.",
    button: "Otwórz powiadomienia",
    why: (org) => `Dostajesz ten e-mail, bo ktoś w ${org} połączył twój plan z agentem.`,
    personal: {
      why: () => "Dostajesz ten e-mail, bo w twojej przestrzeni roboczej połączono twój plan z agentem.",
    },
  },
  planWaiting: {
    subject: "Twój zespół czeka",
    preheader: `Twoja przestrzeń robocza jest gotowa. Do startu potrzebny jest plan ${brand.name}.`,
    headline: "Twój zespół czeka",
    body: (agents, channels, routines) => {
      const a = plural("pl", agents, {
        one: `1 agent`,
        few: `${agents} agenci`,
        many: `${agents} agentów`,
        other: `${agents} agenta`,
      });
      const c = plural("pl", channels, {
        one: `1 kanał`,
        few: `${channels} kanały`,
        many: `${channels} kanałów`,
        other: `${channels} kanału`,
      });
      const r = plural("pl", routines, {
        one: `1 rutyna`,
        few: `${routines} rutyny`,
        many: `${routines} rutyn`,
        other: `${routines} rutyny`,
      });
      return routines > 0
        ? `Gotowe: ${a}, ${c} i ${r}. Do startu potrzebny jest plan ${brand.name}.`
        : `Gotowe: ${a} i ${c}. Do startu potrzebny jest plan ${brand.name}.`;
    },
    button: `Zobacz plany ${brand.name}`,
    why: (org) => `Ten e-mail przyszedł, bo prowadzisz ${org} w ${brand.name}. Wysyłamy tylko dwa takie powiadomienia.`,
    personal: {
      subject: "Twoi agenci czekają",
      headline: "Twoi agenci czekają",
      body: (agents, _channels, routines) => {
        const a = plural("pl", agents, {
          one: `1 agent`,
          few: `${agents} agenci`,
          many: `${agents} agentów`,
          other: `${agents} agenta`,
        });
        const r = plural("pl", routines, {
          one: `1 rutyna`,
          few: `${routines} rutyny`,
          many: `${routines} rutyn`,
          other: `${routines} rutyny`,
        });
        return `Gotowe: ${routines > 0 ? `${a} i ${r}` : a}. Brakuje tylko planu ${brand.name}.`;
      },
      why: () =>
        `Ten e-mail przyszedł, bo ta przestrzeń robocza w ${brand.name} należy do ciebie. Wysyłamy tylko dwa takie powiadomienia.`,
    },
    picked: {
      first: {
        subject: "Twój pierwszy agent jest gotowy i czeka na ciebie",
        preheader: "Twoja AI znalazła, od czego zacząć. Zostało tylko zatrudnić.",
        headline: "Twój pierwszy agent jest gotowy",
        body: (ai, agent, _feminine, role, today) => [
          ai ? `Twój ${ai} znalazł, od czego zacząć: ` : "Twoja AI znalazła, od czego zacząć: ",
          { b: agent },
          ...(role ? [` (${role})`] : []),
          ...(today > 0
            ? [
                plural("pl", today, {
                  one: ", z 1 wynikiem gotowym na dziś",
                  few: `, z ${today} wynikami gotowymi na dziś`,
                  many: `, z ${today} wynikami gotowymi na dziś`,
                  other: `, z ${today} wynikami gotowymi na dziś`,
                }),
              ]
            : []),
          ". Zostało tylko zatrudnić.",
        ],
        button: "Zatrudnij zespół",
        personal: { subject: "Twój pierwszy agent jest gotowy i czeka na ciebie", button: "Zatrudnij swoich agentów" },
      },
      later: {
        subject: (today) =>
          today > 1
            ? plural("pl", today, {
                one: `Pierwszy ${today} wynik jeszcze nie ruszył`,
                few: `Pierwsze ${today} wyniki jeszcze nie ruszyły`,
                many: `Pierwszych ${today} wyników jeszcze nie ruszyło`,
                other: `Pierwszych ${today} wyników jeszcze nie ruszyło`,
              })
            : today === 1
              ? "Pierwszy wynik jeszcze nie ruszył"
              : "Twój pierwszy agent jeszcze nie zaczął",
        preheader: "Zatrudnij dziś, a praca ruszy dziś.",
        headline: (today) =>
          today > 1
            ? plural("pl", today, {
                one: `Pierwszy ${today} wynik jeszcze nie ruszył`,
                few: `Pierwsze ${today} wyniki jeszcze nie ruszyły`,
                many: `Pierwszych ${today} wyników jeszcze nie ruszyło`,
                other: `Pierwszych ${today} wyników jeszcze nie ruszyło`,
              })
            : today === 1
              ? "Pierwszy wynik jeszcze nie ruszył"
              : "Twój pierwszy agent jeszcze nie zaczął",
        body: (agent, _feminine, today, org) =>
          today > 0
            ? ["Co ", { b: agent }, " dostarczy pierwszego dnia w ", { b: org }, ":"]
            : [{ b: agent }, " wciąż czeka na plan dla ", { b: org }, ", żeby zacząć."],
        start: (agent) => ["Zatrudnij dziś, a ", { b: agent }, " zacznie dziś."],
        button: "Zatrudnij zespół",
        personal: {
          body: (agent, _feminine, today) =>
            today > 0
              ? ["Co ", { b: agent }, " dostarczy pierwszego dnia:"]
              : [{ b: agent }, " wciąż czeka na twój plan, żeby zacząć."],
          button: "Zatrudnij swoich agentów",
        },
      },
    },
  },
  githubLinked: {
    subject: `Do twojego konta ${brand.name} połączono konto GitHub`,
    preheader: "Jeśli to nie ty, możesz je odłączyć przez 7 dni.",
    headline: "Połączono konto GitHub",
    body: (login, day, time) => [
      "Konto GitHub ",
      { b: login },
      ` zostało połączone z twoim kontem ${day} o ${time}. Jego komentarze na GitHubie budzą teraz agentów w twoim imieniu.`,
    ],
    notYou:
      "To nie ty? Naciśnij przycisk w ciągu 7 dni. Konto GitHub zostanie odłączone, a każda sesja twojego konta wylogowana.",
    button: "To nie ja",
    small: "Jeśli to ty, nie musisz nic robić.",
    why: `Otrzymujesz tę wiadomość, ponieważ do twojego konta ${brand.name} połączono konto GitHub.`,
  },
  surface: {
    linked: {
      subject: (surface) => `${surface} połączono z Twoim kontem ${brand.name}`,
      preheader: "Twój asystent odpowiada Ci teraz tam. Jeśli to nie Ty, odłącz to.",
      headline: (surface) => `${surface} połączono`,
      body: (surface, display, org) => [
        { b: display },
        ` w ${surface} rozmawia teraz z Twoim asystentem w `,
        { b: org },
        ".",
      ],
      notYou: "To nie Ty? Odłącz to. Wiadomości stamtąd od razu przestaną trafiać na Twoje konto.",
      button: "Odłącz",
      small: "Jeśli to Ty, nic nie musisz robić. Możesz to odłączyć w każdej chwili w Ustawieniach.",
      why: (surface) => `Otrzymujesz tego e-maila, bo ${surface} połączono z Twoim kontem ${brand.name}.`,
      picture: "Twój asystent, teraz także w telefonie",
    },
    unlinked: {
      subject: (surface) => `${surface} odłączono od Twojego konta ${brand.name}`,
      preheader: "Tożsamość się zmieniła. Połącz ponownie w Ustawieniach, jeśli to Ty.",
      headline: (surface) => `${surface} odłączono`,
      body: (surface, display) => [{ b: display }, ` w ${surface} odłączono, bo zmieniła się tożsamość.`],
      small: "Połącz ponownie w Ustawieniach, jeśli to Ty.",
      why: (surface) => `Otrzymujesz tego e-maila, bo ${surface} było połączone z Twoim kontem ${brand.name}.`,
      picture: "Twój asystent, już nie w telefonie",
    },
    request: {
      subject: (surface) => `Ktoś poprosił o połączenie ${surface} z Twoim kontem ${brand.name}`,
      preheader: "Potwierdź w aplikacji tylko wtedy, gdy ta prośba przed chwilą wyszła od Ciebie.",
      headline: (surface) => `Połączyć ${surface} z Twoim kontem?`,
      body: (surface, display) => [{ b: display }, ` w ${surface} prosi o rozmowę z Twoim asystentem w Twoim imieniu.`],
      onlyYou: (surface) =>
        `Potwierdź tylko wtedy, gdy to Ty i masz teraz otwarty ${surface}. Czat pokazuje tam dwie cyfry. Wpisz je w aplikacji, aby połączyć.`,
      button: "Otwórz aplikację i potwierdź",
      small:
        "Prośba jest ważna 10 minut i daje jedną próbę. Jeśli to nie Ty, zignoruj tego e-maila. Nic nie zostanie połączone.",
      why: (surface) =>
        `Ten e-mail trafił do Ciebie, bo ktoś w ${surface} poprosił o połączenie Twojego konta ${brand.name}.`,
    },
    shared: {
      subject: (surface) => `Z Twoim ${surface} połączono kolejne konto`,
      preheader: "Twoje połączenie działa jak dotąd. Jeśli to nie Ty, odłącz swoje.",
      headline: (surface) => `Kolejne konto w Twoim ${surface}`,
      body: (surface, display) => [
        { b: display },
        ` w ${surface} rozmawia z Twoim asystentem. Przed chwilą tego nadawcę połączono też z innym kontem ${brand.name}. Kto pisze stamtąd, wybiera, z którym kontem rozmawia.`,
      ],
      notYou: "To nie Ty? Odłącz swoje. Wiadomości stamtąd od razu przestaną trafiać na Twoje konto.",
      button: "Odłącz moje",
      small: "Jeśli to Ty, nic nie musisz robić. Twoje połączenie działa jak dotąd.",
      why: (surface) => `Otrzymujesz tego e-maila, bo ${surface} połączono z Twoim kontem ${brand.name}.`,
    },
    code: {
      preheader: "Wpisz go na czacie, aby utworzyć konto. Działa przez 10 minut.",
      body: (surface, display) => [
        { b: display },
        ` w ${surface} prosi o utworzenie konta ${brand.name} z tym adresem. Jeśli to Ty, wpisz ten kod w tamtym czacie.`,
      ],
      onlyYou: "To nie Ty? Nie podawaj nikomu tego kodu. Kto go wpisze, dostanie konto z Twoim adresem.",
      small: "Działa przez 10 minut. Jeśli to nie Ty, zignoruj tego e-maila. Żadne konto nie powstanie.",
      why: (surface) =>
        `Ten e-mail trafił do Ciebie, bo ktoś w ${surface} wpisał ten adres, aby utworzyć konto ${brand.name}.`,
    },
    codeAccount: {
      preheader: "Wpisz go na czacie, aby połączyć konto. Działa przez 10 minut.",
      body: (surface, display) => [
        { b: display },
        ` w ${surface} prosi o rozmowę z Twoim asystentem w Twoim imieniu. Jeśli to Ty, wpisz ten kod w tamtym czacie. Powstanie Twoja przestrzeń robocza, a czat zostanie z nią połączony.`,
      ],
      onlyYou: "To nie Ty? Nie podawaj nikomu tego kodu. Kto go wpisze, rozmawia z Twoim asystentem w Twoim imieniu.",
      small: "Działa przez 10 minut. Jeśli to nie Ty, zignoruj tego e-maila. Nic nie zostanie połączone.",
      why: (surface) =>
        `Ten e-mail trafił do Ciebie, bo ktoś w ${surface} poprosił o połączenie Twojego konta ${brand.name}.`,
    },
    unavailable: {
      subject: (surface) => `Twój asystent nie może jeszcze rozmawiać z Tobą w ${surface}`,
      preheader: "Nic nie zostało połączone. Administrator Twojej przestrzeni roboczej może to zmienić.",
      headline: (surface) => `${surface} nie został połączony`,
      body: (surface, display) => [
        { b: display },
        ` w ${surface} prosi o rozmowę z Twoim asystentem w Twoim imieniu. W Twoich przestrzeniach roboczych asystent nie jest dla Ciebie otwarty, więc nic nie zostało połączone.`,
      ],
      askAdmin:
        "Aby z niego korzystać, poproś administratora swojej przestrzeni roboczej, żeby pozwolił asystentowi rozmawiać z Tobą. Potem poproś ponownie z czatu.",
      button: `Otwórz ${brand.name}`,
      small: "Jeśli to nie Ty, zignoruj tego e-maila.",
      why: (surface) =>
        `Ten e-mail trafił do Ciebie, bo ktoś w ${surface} poprosił o połączenie Twojego konta ${brand.name}.`,
      picture: "Twój asystent, jeszcze nie w Twoim telefonie",
    },
  },
  supportReply: {
    subject: "Odpowiedź na twoją prośbę o pomoc",
    preheader: `W sprawie twojej prośby o pomoc w ${brand.name}.`,
    headline: "Odpowiedź na twoją prośbę o pomoc",
    answers: {
      received: "Dostaliśmy twoją prośbę i już się nią zajmujemy.",
      need_more: "Żeby pomóc, musimy wiedzieć więcej: jakie były twoje kroki, jaki miał być wynik i co się stało.",
      resolved: "Zgłoszony problem został naprawiony.",
      handed_over: "Twoją prośbą zajmuje się teraz człowiek, który ci odpowie.",
    },
    from: (host) =>
      host
        ? atHost(`Odpowiedź od osób, które prowadzą serwer ${brand.name} pod`, "adresem", host)
        : `Odpowiedź od ${brand.name}.`,
    ai: "Tę odpowiedź napisał asystent AI.",
    reply: (address) => ["Aby odpowiedzieć, napisz na ", { mail: address }, "."],
    why: `Otrzymujesz tę wiadomość w odpowiedzi na twoją prośbę o pomoc w ${brand.name}.`,
  },
};
