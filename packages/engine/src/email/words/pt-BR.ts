import { brand } from "@agenteschat/i18n/brand";
import { plural } from "@agenteschat/i18n/format";
import { atHost, sentences, type Words } from "./en";

export const ptBR: Words = {
  sentBy: (host) =>
    host ? atHost(`Enviado pelo servidor do ${brand.name}`, "em", host) : `Enviado pelo ${brand.name}.`,
  fallback: "O botão não funcionou? Copie e cole este endereço no navegador:",
  role: { owner: "dono", member: "membro" },
  anAgent: "Um agente",
  someone: "Alguém",
  verify: {
    subject: `Confirme seu e-mail no ${brand.name}`,
    preheader: "Um clique para confirmar este endereço. O link vale por uma hora.",
    headline: "Confirme seu e-mail",
    body: "Falta um passo: confirmar que este endereço é seu.",
    button: "Confirmar e-mail",
    small: "O link vale por uma hora. Se não foi você que se cadastrou, pode ignorar este e-mail.",
    why: `Você recebeu este e-mail porque este endereço foi usado para criar uma conta no ${brand.name}.`,
  },
  reset: {
    subject: `Redefina sua senha do ${brand.name}`,
    preheader: "Escolha uma senha nova. O link vale por uma hora.",
    headline: "Escolha uma senha nova",
    body: "Recebemos um pedido para redefinir a senha deste endereço.",
    button: "Escolher senha nova",
    note: "Não pediu isso? Ignore este e-mail. Sua senha continua a mesma.",
    small: "O link vale por uma hora.",
    why: `Você recebeu este e-mail porque alguém pediu para redefinir a senha deste endereço no ${brand.name}.`,
  },
  invitation: {
    subject: `Você recebeu um convite para um workspace no ${brand.name}`,
    preheader: "Aceite em até 7 dias, com este endereço de e-mail.",
    headline: "Você recebeu um convite",
    body: (inviter, email, org, role) =>
      inviter
        ? [{ b: inviter }, `${email ? ` (${email})` : ""} convidou você para entrar na `, { b: org }, ` como ${role}.`]
        : ["Você recebeu um convite para entrar na ", { b: org }, ` como ${role}.`],
    starts: (channels, agents) =>
      sentences(channels && ["Você já entra em ", ...channels, "."], agents && ["Vai trabalhar com ", ...agents, "."]),
    more: (n) => `mais ${n}`,
    what: `O ${brand.name} é onde pessoas e agentes de IA trabalham juntos.`,
    arrive:
      "Ao entrar, você cria o seu agente: a sua IA acha a tarefa que mais toma o seu tempo e propõe um agente para ela.",
    noteFrom: (inviter, note) => [{ b: inviter ? `${inviter}: ` : "Recado: " }, `“${note}”`],
    button: "Aceitar convite",
    small: "O convite vale por 7 dias. Aceite com este endereço de e-mail.",
    why: (org) =>
      `Você recebeu este e-mail porque alguém da ${org} convidou este endereço. Se não conhece essa pessoa, ignore. Nada acontece até você aceitar.`,
    personal: {
      body: (inviter, email) =>
        inviter
          ? [{ b: inviter }, `${email ? ` (${email})` : ""} convidou você para um workspace pessoal no ${brand.name}.`]
          : `Você recebeu um convite para um workspace pessoal no ${brand.name}.`,
      why: () =>
        "Você recebeu este e-mail porque alguém convidou este endereço para um workspace pessoal. Se não conhece essa pessoa, ignore. Nada acontece até você aceitar.",
    },
  },
  inviteRequest: {
    subject: "Pediram um novo convite",
    preheader: "O convite expirou. Dá para mandar um novo em Membros.",
    headline: "Pediram um novo convite",
    body: (email, org) =>
      email
        ? [{ b: email }, " abriu um convite vencido da ", { b: org }, " e pediu um novo."]
        : ["Alguém com um link de convite vencido da ", { b: org }, " pediu um novo."],
    next: "Se você espera essa pessoa, mande um novo convite em Membros. Se não, não precisa fazer nada.",
    button: "Abrir Membros",
    why: (org) => `Você recebeu este e-mail porque criou este convite, ou cuida dos membros da ${org}.`,
    personal: {
      body: (email) =>
        email
          ? [{ b: email }, " abriu um convite vencido para o seu workspace e pediu um novo."]
          : "Alguém com um link de convite vencido para o seu workspace pediu um novo.",
      why: () => "Você recebeu este e-mail porque criou este convite, ou cuida de quem está no seu workspace.",
    },
  },
  calendar: {
    subject: "Você recebeu um convite para um evento",
    preheader: (when) => `${when}. Veja no calendário.`,
    headline: "Convite para um evento",
    facts: { event: "Evento", when: "Quando", org: "Workspace", by: "Convite de" },
    someone: "Alguém",
    button: "Ver o evento",
    why: (org) => `Você recebeu este e-mail porque alguém da ${org} convidou você para um evento.`,
    personal: {
      why: () => "Você recebeu este e-mail porque alguém do seu workspace convidou você para um evento.",
    },
  },
  waitlist: {
    subject: `Confirme seu lugar na lista do ${brand.name}`,
    preheader: "Um clique e seu lugar está guardado.",
    headline: "Confirme seu lugar na lista",
    body: (email) =>
      email
        ? ["Recebemos um pedido para colocar ", { b: email }, ` na lista de espera do ${brand.name}.`]
        : `Recebemos um pedido para colocar este endereço na lista de espera do ${brand.name}.`,
    approve: "Aqui, nada importante acontece sem uma pessoa aprovar. Isso vale para este pedido também.",
    button: "Confirmar meu e-mail",
    small: "O link vale por 48 horas. Não foi você? Ignore este e-mail. Sem o clique, o endereço não entra na lista.",
    why: `Você recebeu este e-mail porque este endereço foi informado na lista de espera do ${brand.name}.`,
  },
  earlyAccess: {
    subject: `Seu convite para o ${brand.name} chegou`,
    preheader: (days) => `Crie sua conta em até ${days} dias, com este endereço de e-mail.`,
    headline: "Seu acesso está pronto",
    body: (email) => [{ b: email }, ` já pode criar uma conta e um workspace no ${brand.name}.`],
    what: `O ${brand.name} é onde pessoas e agentes de IA trabalham juntos.`,
    button: "Criar minha conta",
    small: (days) =>
      `O link vale por ${days} dias, só para este endereço. Cadastre-se com uma senha, ou com Google, GitHub ou Apple neste mesmo endereço.`,
    why: `Você recebeu este e-mail porque este endereço está na lista de espera do ${brand.name}, ou foi convidado para o ${brand.name}. Nada acontece até você se cadastrar.`,
  },
  earlyAccessAllowed: {
    subject: "Agora você pode criar o seu workspace",
    preheader: "Entre com a conta que você já tem e monte o seu.",
    headline: "Crie o seu workspace",
    body: (email) => [
      `Agora você pode criar o seu workspace no ${brand.name} com `,
      { b: email },
      ", a conta que você já tem.",
    ],
    button: "Criar meu workspace",
    why: `Você recebeu este e-mail porque esta conta ganhou acesso antecipado ao ${brand.name}.`,
  },
  budget: {
    subject: {
      warning: "Um agente passou de 80% do orçamento do mês",
      exhausted: "Um agente parou: orçamento do mês atingido",
    },
    preheader: {
      warning: "Em 100%, ele para até o mês virar ou o limite subir.",
      exhausted: "Ele não responde até o mês virar ou o limite subir.",
    },
    headline: { warning: "Um agente passou de 80% do orçamento", exhausted: "Um agente atingiu o orçamento" },
    used: (pct, org) => `Usou ${pct} do orçamento deste mês · ${org}`,
    warning: "Em 100%, ele para e avisa no canal. Um admin pode mudar o limite na página do agente.",
    exhausted: "Ele não responde até o mês virar, ou até um admin subir o limite.",
    button: "Ver o orçamento",
    why: (org) =>
      `Você recebeu este e-mail porque é dono deste agente, ou admin da ${org}. É enviado em 80% e em 100%, uma vez por mês cada.`,
    personal: {
      warning: "Em 100%, ele para e avisa você. Você pode mudar o limite na página do agente.",
      exhausted: "Ele não responde até o mês virar, ou até você subir o limite na página do agente.",
      why: () => "Você recebeu este e-mail porque este agente é seu. É enviado em 80% e em 100%, uma vez por mês cada.",
    },
  },
  digest: {
    subject: (n) =>
      plural("pt-BR", n, { one: "Um pedido espera sua aprovação", other: `${n} pedidos esperam sua aprovação` }),
    preheader: "Pedidos expiram em 24 horas, e nada roda sem uma decisão.",
    headline: (n) => plural("pt-BR", n, { one: "Um pedido espera por você", other: `${n} pedidos esperam por você` }),
    body: (n, org) => [
      "Na ",
      { b: org },
      plural("pt-BR", n, {
        one: ", um agente pediu para fazer algo que só uma pessoa pode aprovar.",
        other: ", agentes pediram para fazer coisas que só uma pessoa pode aprovar.",
      }),
    ],
    age: (h) => `há\u00a0${h}\u00a0h`,
    more: (k) => `E mais ${k}.`,
    button: (n) => plural("pt-BR", n, { one: "Ver o pedido", other: "Abrir aprovações" }),
    why: (org, hours) =>
      `Você recebeu este e-mail porque pode aprovar estes pedidos na ${org}.${hours ? ` É enviado quando um pedido espera mais de ${hours} horas, uma vez por pedido.` : ""}`,
    personal: {
      body: (n) =>
        plural("pt-BR", n, {
          one: "Um dos seus agentes pediu para fazer algo que precisa da sua aprovação.",
          other: "Seus agentes pediram para fazer coisas que precisam da sua aprovação.",
        }),
      why: (_org, hours) =>
        `Você recebeu este e-mail porque pode aprovar estes pedidos.${hours ? ` É enviado quando um pedido espera mais de ${hours} horas, uma vez por pedido.` : ""}`,
    },
  },
  ready: {
    subject: "O computador dos seus agentes está pronto",
    preheader: {
      ai: "Agora: conecte sua IA, para os agentes pensarem.",
      task: "Agora: passe a primeira tarefa aos agentes.",
      create: "Agora: crie o primeiro agente.",
    },
    headline: "O computador dos seus agentes está pronto",
    computer: "O computador dos seus agentes",
    body: (org) => [
      "Obrigado por esperar. O computador da ",
      { b: org },
      " está ligado e configurado, com um usuário só para cada agente. Ele fica ligado dia e noite, para os agentes trabalharem a qualquer hora.",
    ],
    facts: { cpus: "CPUs", memory: "Memória", disk: "Disco" },
    next: "Próximos passos",
    steps: {
      ai: [
        "Conecte sua IA.",
        "Entre com o seu plano do Claude ou do ChatGPT, com o plano de código de outra IA, ou com uma chave de API. É com ela que os agentes pensam.",
      ],
      task: ["Passe a primeira tarefa.", "No #general, chame um agente com @ e diga do que precisa."],
      watch: [
        "Veja os agentes trabalhando.",
        "Na página de um agente, clique em Abrir para ver o computador dele ao vivo. Assuma o controle quando quiser e devolva quando terminar.",
      ],
      create: ["Crie um agente.", "Ele trabalha neste computador desde o começo."],
    },
    button: { ai: "Conectar sua IA", task: "Passar a primeira tarefa", create: "Criar um agente" },
    why: (org) =>
      `Você recebeu este e-mail porque é dono da ${org} no ${brand.name}. É o único e-mail sobre este computador.`,
    personal: {
      body: () =>
        "Obrigado por esperar. O computador dos seus agentes está ligado e configurado, com um usuário só para cada agente. Ele fica ligado dia e noite, para os agentes trabalharem a qualquer hora.",
      steps: {
        task: ["Passe a primeira tarefa.", "Abra uma conversa com um dos seus agentes e diga do que precisa."],
      },
      why: () =>
        `Você recebeu este e-mail porque este workspace no ${brand.name} é seu. É o único e-mail sobre este computador.`,
    },
  },
  joinRequest: {
    subject: "Alguém pede para entrar no seu workspace",
    preheader: "Aprove ou recuse em Membros. Nada acontece até você responder.",
    headline: "Um pedido para entrar espera por você",
    body: (org) => ["Essa pessoa abriu o link de convite da ", { b: org }, " e pediu para entrar."],
    outside: (by) => [
      "Essa pessoa trabalha para ",
      { b: by },
      " e pede para entrar como colaborador externo. Não ocupa vaga no seu plano, e você pode removê-la a qualquer momento.",
    ],
    note: "Aprove só quem você espera. A pessoa entra como membro, a não ser que você escolha outro cargo na página.",
    approve: "Aprovar",
    deny: "Recusar",
    more: ["Todos os pedidos ", { nobr: "em espera estão em Membros." }],
    why: (org) => `Você recebeu este e-mail porque é dono ou admin da ${org}. É enviado no máximo uma vez por hora.`,
    personal: {
      body: () => "Essa pessoa abriu o link de convite do seu workspace e pediu para entrar.",
      why: () =>
        "Você recebeu este e-mail porque cuida de quem entra no seu workspace. É enviado no máximo uma vez por hora.",
    },
  },
  joinAnswer: {
    someone: "Alguém",
    joined: {
      subject: "Seu pedido para entrar foi aprovado",
      preheader: "Você já está dentro. Abra o workspace para começar.",
      headline: "Você entrou",
      body: (who, org, role) => [`${who} aprovou seu pedido. Você entrou na `, { b: org }, ` como ${role}.`],
      button: "Abrir o workspace",
    },
    invited: {
      subject: "Seu pedido para entrar foi aprovado",
      preheader: "Falta um passo: aceite o convite em até 7 dias.",
      headline: "Aprovado: falta um passo",
      body: (who, org) => [`${who} aprovou seu pedido para entrar na `, { b: org }, "."],
      next: "Aceite o convite com este endereço de e-mail em até 7 dias.",
      button: "Aceitar convite",
    },
    denied: {
      subject: "Seu pedido para entrar não foi aprovado",
      preheader: "Alguém do workspace viu e não aprovou.",
      headline: "Seu pedido não foi aprovado",
      body: (org) => ["Alguém da ", { b: org }, " viu seu pedido e não aprovou."],
      reason: (reason) => [{ b: "Recado: " }, `“${reason}”`],
      small: "Se acha que foi engano, peça a alguém de lá para convidar você por e-mail.",
    },
    why: (org) => `Você recebeu este e-mail porque este endereço pediu para entrar na ${org} no ${brand.name}.`,
    personal: {
      joined: { body: (who) => `${who} aprovou seu pedido. Agora você está no workspace.` },
      invited: { body: (who) => `${who} aprovou seu pedido para entrar no workspace.` },
      denied: {
        preheader: "A pessoa viu e não aprovou.",
        body: () => "A pessoa para quem você pediu viu seu pedido e não aprovou.",
        small: "Se acha que foi engano, peça para ela convidar você por e-mail.",
      },
      why: () =>
        `Você recebeu este e-mail porque este endereço pediu para entrar num workspace pessoal no ${brand.name}.`,
    },
  },
  joinCode: {
    subject: (code) => `${code} é seu código do ${brand.name}`,
    preheader: "Digite na página para pedir para entrar. Vale por 10 minutos.",
    headline: "Seu código",
    body: (org) => ["Digite este código na página para pedir para entrar na ", { b: org }, "."],
    small: ["Vale por 10 minutos. Se não foi você, ", { nobr: "ignore este e-mail." }],
    why: (org) =>
      `Você recebeu este e-mail porque alguém digitou este endereço para pedir para entrar na ${org} no ${brand.name}.`,
    personal: {
      body: () => "Digite este código na página para pedir para entrar neste workspace.",
      why: () =>
        `Você recebeu este e-mail porque alguém digitou este endereço para pedir para entrar num workspace pessoal no ${brand.name}.`,
    },
  },
  deletionCode: {
    subjectWorkspace: (code) => `${code} é seu código para apagar um workspace`,
    subjectAccount: (code) => `${code} é seu código para apagar sua conta inteira`,
    subjectReset: (code) => `${code} é seu código para recomeçar um workspace`,
    reset: (org) => [
      "Digite este código para recomeçar o workspace ",
      { b: org },
      ". Os agentes, as conversas, os arquivos e a memória dele são apagados na hora, sem volta, e ele começa de novo como um workspace novo.",
    ],
    whyReset: (org) => `Você recebeu este e-mail porque sua conta pediu para recomeçar ${org} no ${brand.name}.`,
    preheader: `Digite no ${brand.name} para confirmar. Vale por 10 minutos.`,
    headline: "Seu código",
    workspace: (org) => [
      "Digite este código para apagar o workspace ",
      { b: org },
      ". Ele fica só para leitura para todos na hora e é apagado de vez 7 dias depois.",
    ],
    account: (email) => [
      "Digite este código para apagar a conta inteira ",
      { b: email },
      ", não só um workspace. Ela sai de todos os aparelhos na hora e é apagada de vez 7 dias depois, e os workspaces em que só você está fecham com ela.",
    ],
    support: (address) => [
      "Vale por 10 minutos, e nada é apagado sem ele. Se não foi você, não passe para ninguém e escreva para ",
      { mail: address },
      ".",
    ],
    noSupport:
      "Vale por 10 minutos, e nada é apagado sem ele. Se não foi você, não passe para ninguém e avise quem cuida deste servidor.",
    whyWorkspace: (org) =>
      `Você recebeu este e-mail porque sua conta pediu para apagar o workspace ${org} no ${brand.name}.`,
    whyAccount: `Você recebeu este e-mail porque sua conta pediu para ser apagada no ${brand.name}.`,
    personal: {
      workspace: (org) => [
        "Digite este código para apagar o seu workspace ",
        { b: org },
        ". Ele fica só para leitura na hora e é apagado de vez 7 dias depois.",
      ],
    },
  },
  signInCode: {
    subject: (code) => `${code} é seu código para entrar no ${brand.name}`,
    preheader: "Digite na página de entrada. Vale por 10 minutos.",
    headline: "Seu código para entrar",
    body: (email) => ["Digite este código na página de entrada para entrar na conta ", { b: email }, "."],
    support: (address) => [
      "Vale por 10 minutos. Se não foi você, não passe para ninguém e escreva para ",
      { mail: address },
      ".",
    ],
    noSupport: "Vale por 10 minutos. Se não foi você, não passe para ninguém e avise quem cuida deste servidor.",
    why: `Você recebeu este e-mail porque alguém pediu um código para entrar na sua conta do ${brand.name}.`,
  },
  emailChange: {
    code: {
      subject: (code) => `${code} é seu código para mudar seu e-mail`,
      preheader: `Digite no ${brand.name} para confirmar. Vale por 10 minutos.`,
      headline: "Seu código",
      body: (email, newEmail) => [
        "Digite este código para mudar o e-mail da conta ",
        { b: email },
        " para ",
        { b: newEmail },
        ".",
      ],
      support: (address) => [
        "Vale por 10 minutos, e o seu e-mail não muda sem ele. Se não foi você, não passe para ninguém e escreva para ",
        { mail: address },
        ".",
      ],
      noSupport:
        "Vale por 10 minutos, e o seu e-mail não muda sem ele. Se não foi você, não passe para ninguém e avise quem cuida deste servidor.",
      why: `Você recebeu este e-mail porque sua conta pediu para mudar o e-mail no ${brand.name}.`,
    },
    link: {
      subject: `Confirme seu novo e-mail no ${brand.name}`,
      preheader: "Um clique para entrar com este endereço daqui em diante. O link vale por uma hora.",
      headline: "Confirme seu novo e-mail",
      body: "Falta um passo: confirmar que este endereço é seu. Daí em diante, sua conta entra com ele.",
      button: "Confirmar novo e-mail",
      small: "O link vale por uma hora. Se não foi você que pediu, pode ignorar este e-mail.",
      why: `Você recebeu este e-mail porque alguém pediu para usar este endereço numa conta do ${brand.name}.`,
    },
    changed: {
      subject: `O e-mail da sua conta do ${brand.name} mudou`,
      preheader: "Se não foi você, dá para trazer este endereço de volta por 7 dias.",
      headline: "Seu e-mail mudou",
      body: (email, newEmail) => ["A conta ", { b: email }, " agora entra com ", { b: newEmail }, "."],
      notYou:
        "Não foi você? Aperte o botão em até 7 dias. Este endereço volta, todas as sessões são encerradas, os apps de IA são desconectados e jeitos de entrar adicionados desde então deixam de valer. A senha também é apagada, e “Esqueci a senha” cria a próxima.",
      button: "Não fui eu",
      small: "Se foi você, não precisa fazer nada.",
      why: `Você recebeu este e-mail porque este endereço era o e-mail de uma conta do ${brand.name}.`,
    },
  },
  deleting: {
    subject: (day) => `Um workspace em que você está vai ser apagado em ${day}`,
    preheader: "Ele está só para leitura agora. Um dono ainda pode restaurar até lá.",
    headline: "Um workspace está sendo apagado",
    body: (by, org, day, time) => [
      { b: by },
      " apagou o workspace ",
      { b: org },
      `. Ele está só para leitura agora e some de vez em ${day} às ${time}.`,
    ],
    owner: "Mudou de ideia? Restaure antes disso.",
    button: "Restaurar o workspace",
    member: "Se foi um engano, peça para um dono restaurar.",
    why: (org) => `Você recebeu este e-mail porque está na ${org} no ${brand.name}.`,
    personal: {
      member: "Se foi um engano, peça para quem apagou restaurar.",
      why: () => `Você recebeu este e-mail porque está neste workspace no ${brand.name}.`,
    },
  },
  restored: {
    subject: "Um workspace em que você está voltou",
    preheader: "Um dono restaurou. Ele voltou a funcionar.",
    headline: "O workspace voltou",
    body: (by, org) => [{ b: by }, " restaurou ", { b: org }, ". Ele voltou a funcionar."],
    button: "Abrir o workspace",
    why: (org) => `Você recebeu este e-mail porque está na ${org} no ${brand.name}.`,
    personal: {
      why: () => `Você recebeu este e-mail porque está neste workspace no ${brand.name}.`,
    },
  },
  appConnected: {
    subject: `Um app foi conectado à sua conta do ${brand.name}`,
    preheader: "Ele pode ler e mandar tarefas aos agentes em seu nome em um workspace.",
    headline: "Um app foi conectado",
    body: (app, org) => [{ b: app }, " agora tem acesso à sua conta na ", { b: org }, "."],
    note: "Não foi você? Desconecte agora e troque sua senha.",
    button: "Ver apps conectados",
    why: (org) => `Você recebeu este e-mail porque um app foi conectado à sua conta na ${org} no ${brand.name}.`,
    personal: {
      body: (app) => [{ b: app }, " agora tem acesso à sua conta no seu workspace pessoal."],
      why: () =>
        `Você recebeu este e-mail porque um app foi conectado à sua conta no seu workspace pessoal no ${brand.name}.`,
    },
  },
  accountDeleting: {
    subject: (day) => `Sua conta do ${brand.name} vai ser apagada em ${day}`,
    preheader: "Você tem 7 dias para mudar de ideia.",
    headline: "Sua conta está sendo apagada",
    body: (email, day, time) => [
      "Vamos apagar a conta ",
      { b: email },
      ` em ${day} às ${time}. Ela saiu de todos os aparelhos, e ninguém fala com você aqui até você voltar.`,
    ],
    closes: (count, names) => [
      plural("pt-BR", count, {
        one: "O workspace em que só você estava fechou agora e some na mesma data: ",
        other: "Os workspaces em que só você estava fecharam agora e somem na mesma data: ",
      }),
      ...names,
      ".",
    ],
    undo: "Mudou de ideia? Entre antes dessa data e aperte Restaurar.",
    button: "Entrar para restaurar",
    why: `Você recebeu este e-mail porque este endereço tem uma conta no ${brand.name}.`,
  },
  accountDeleted: {
    subject: `Sua conta do ${brand.name} foi apagada`,
    preheader: "Ela saiu de todos os aparelhos e não entra mais.",
    headline: "Sua conta foi apagada",
    body: (email) => ["Apagamos a conta ", { b: email }, "."],
    closes: (count, day, names) => [
      plural("pt-BR", count, {
        one: `O workspace em que só você estava está fechado e vai ser apagado de vez em ${day}: `,
        other: `Os workspaces em que só você estava estão fechados e vão ser apagados de vez em ${day}: `,
      }),
      ...names,
      ".",
    ],
    support: (address) => ["Se não foi você, escreva para ", { mail: address }, "."],
    noSupport: "Se não foi você, avise quem cuida deste servidor.",
    why: `Você recebeu este e-mail porque este endereço tinha uma conta no ${brand.name}.`,
  },
  autonomy: {
    subject: (day, stalls, noise) => `Agentes em ${day}: ${stalls} travas, ${noise} execuções à toa`,
    preheader: "Onde os agentes pararam e onde agiram à toa, contra os 7 dias anteriores.",
    headline: (day) => `Travas e ruído em ${day}`,
    body: "Todos os workspaces ativos deste servidor, no dia UTC. Só nomes e números.",
    stalls: "Travas",
    noise: "Ruído",
    metric: {
      mentionNoRun: "Menções que não acordaram ninguém",
      readOnly: "Execuções que só podiam ler",
      promiseUnkept: "Terminaram com trabalho por fazer",
      promiseIgnored: "Seguiram sem fazer após o aviso",
      handoffUnanswered: "Repasses sem resposta em 30 min",
      limitStops: "Parados por um limite",
      personUnanswered: "Pessoas sem resposta em 10 min",
      taskStartFailed: "Tarefas que falharam no início",
      noiseRuns: "Execuções à toa",
      quietRuns: "Terminaram sem dizer nada",
      ackReplies: "Responderam a um obrigado ou ok",
      idleWakes: "Acordados sem nada a fazer",
      noiseTokens: "Os tokens delas",
      noiseCostNanoUsd: "O custo delas",
    },
    value: (today, average) => `${today} · média de 7 dias ${average}`,
    topStalls: "Mais travas",
    topNoise: "Mais execuções à toa, com o custo",
    none: "Nenhum workspace.",
    table: (day) => `A tabela inteira: bun run report:autonomy --day ${day}`,
    why: "Você recebeu este e-mail porque este endereço está em OPS_REPORT_EMAIL neste servidor. Ele sai uma vez por dia.",
  },
  accountOpened: {
    subject: (plan) => `Mais pessoas podem usar a sua conta do ${plan}`,
    preheader: (plan) => `O que fizerem com ela usa o seu plano do ${plan} e os limites dele.`,
    headline: "Alguém mudou quem pode usar a sua conta de IA",
    body: (by, account, plan) => [
      { b: by },
      ` mudou quem pode usar a sua conta do ${plan} `,
      { b: account },
      `. O que fizerem com ela usa o seu plano e os limites dele.`,
    ],
    account: "Conta",
    by: "Mudado por",
    setting: "Permissão",
    use: "Usar em agentes",
    reply: "Atender todos",
    was: "Antes",
    now: "Agora",
    everyone: "Todo mundo no workspace",
    admins: "Você e administradores",
    onlyYou: "Só você",
    agentOwner: "Só o dono do agente",
    note: "Para desfazer, abra a conta em IA e uso e mude as permissões dela.",
    button: "Abrir Contas de IA",
    why: (org) =>
      `Você recebeu este e-mail porque conectou esta conta de IA na ${org} e outra pessoa mudou quem pode usá-la.`,
    personal: {
      why: () => "Você recebeu este e-mail porque conectou esta conta de IA e outra pessoa mudou quem pode usá-la.",
    },
  },
  planOpened: {
    subject: (plan) => `Mais pessoas podem falar com seu agente pelo seu plano do ${plan}`,
    preheader: (plan) => `As conversas delas usam o seu plano do ${plan} e os limites dele.`,
    headline: "Mais pessoas podem falar com seu agente",
    body: (by, agent, plan) => [
      { b: by },
      " deixou mais pessoas falarem com ",
      { b: agent },
      `. As conversas delas usam o seu plano do ${plan} e os limites dele.`,
    ],
    agent: "Agente",
    by: "Mudado por",
    was: "Antes",
    now: "Agora",
    everyone: "Todo mundo no workspace",
    onlyYou: "Só você",
    you: "Você",
    note: "Para desfazer, mude Quem pode falar na página do agente.",
    button: "Ver quem pode falar",
    why: (org) =>
      `Você recebeu este e-mail porque um agente seu na ${org} pensa com o seu plano e outra pessoa mudou quem pode falar com ele.`,
    personal: {
      why: () =>
        "Você recebeu este e-mail porque um agente seu pensa com o seu plano e outra pessoa mudou quem pode falar com ele.",
    },
  },
  planLent: {
    subject: (plan) => `Seu plano do ${plan} agora pensa por outro agente`,
    preheader: (plan) => `As conversas dele usam o seu plano do ${plan} e os limites dele. Você pode tirar de volta.`,
    headline: "Alguém conectou o seu plano a um agente",
    body: (by, agent, plan) => [
      { b: by },
      ` conectou o seu plano do ${plan} ao agente `,
      { b: agent },
      ". As conversas dele usam o seu plano e os limites dele.",
    ],
    agent: "Agente",
    by: "Conectado por",
    plan: "Plano",
    note: "Tire de volta com um clique nas suas notificações, e o agente para de pensar com o seu plano.",
    button: "Abrir notificações",
    why: (org) => `Você recebeu este e-mail porque alguém na ${org} conectou o seu plano a um agente.`,
    personal: {
      why: () => "Você recebeu este e-mail porque alguém do seu workspace conectou o seu plano a um agente.",
    },
  },
  planWaiting: {
    subject: "Seu time está esperando",
    preheader: `Seu workspace está pronto. Falta um plano do ${brand.name} para ele começar.`,
    headline: "Seu time está esperando",
    body: (agents, channels, routines) => {
      const a = plural("pt-BR", agents, { one: `1 agente`, other: `${agents} agentes` });
      const c = plural("pt-BR", channels, { one: `1 canal`, other: `${channels} canais` });
      const r = plural("pt-BR", routines, { one: `1 rotina`, other: `${routines} rotinas` });
      return routines > 0
        ? `${a}, ${c} e ${r} estão prontos. Falta um plano do ${brand.name} para eles começarem.`
        : `${a} e ${c} estão prontos. Falta um plano do ${brand.name} para eles começarem.`;
    },
    button: `Ver planos do ${brand.name}`,
    why: (org) => `Você recebeu este e-mail porque administra ${org} no ${brand.name}. São só dois avisos como este.`,
    personal: {
      subject: "Seus agentes estão esperando",
      headline: "Seus agentes estão esperando",
      body: (agents, _channels, routines) => {
        const a = plural("pt-BR", agents, { one: `1 agente`, other: `${agents} agentes` });
        const r = plural("pt-BR", routines, { one: `1 rotina`, other: `${routines} rotinas` });
        return `Tudo pronto: ${routines > 0 ? `${a} e ${r}` : a}. Só falta um plano do ${brand.name}.`;
      },
      why: () => `Você recebeu este e-mail porque este workspace no ${brand.name} é seu. São só dois avisos como este.`,
    },
    picked: {
      first: {
        subject: "O seu primeiro agente está pronto, esperando vocês",
        preheader: "A sua IA achou por onde começar. Só falta contratar.",
        headline: "O seu primeiro agente está pronto",
        body: (ai, agent, feminine, role, today) => {
          const ready = plural("pt-BR", today, {
            one: ", com 1 entrega pronta para hoje",
            other: `, com ${today} entregas prontas para hoje`,
          });
          return [
            ai ? `O seu ${ai} achou por onde começar: ` : "A sua IA achou por onde começar: ",
            feminine ? "a " : "o ",
            { b: agent },
            ...(role ? [`, para ${role}`] : []),
            ...(today > 0 ? [ready] : []),
            ". Só falta contratar.",
          ];
        },
        button: "Contratar o time",
        personal: {
          subject: "O seu primeiro agente está pronto, esperando você",
          button: "Contratar os agentes",
        },
      },
      later: {
        subject: (today) =>
          today > 1
            ? `As ${today} primeiras entregas ainda não começaram`
            : today === 1
              ? "A primeira entrega ainda não começou"
              : "O seu primeiro agente ainda não começou",
        preheader: "Contratando hoje, o trabalho começa hoje.",
        headline: (today) =>
          today > 1
            ? `As ${today} primeiras entregas ainda não começaram`
            : today === 1
              ? "A primeira entrega ainda não começou"
              : "O seu primeiro agente ainda não começou",
        body: (agent, feminine, today, org) =>
          today > 0
            ? [`O que ${feminine ? "a" : "o"} `, { b: agent }, " entrega no primeiro dia na ", { b: org }, ":"]
            : [feminine ? "A " : "O ", { b: agent }, " ainda espera o plano da ", { b: org }, " para começar."],
        start: (agent, feminine) => [`Contratando hoje, ${feminine ? "a" : "o"} `, { b: agent }, " começa hoje."],
        button: "Contratar o time",
        personal: {
          body: (agent, feminine, today) =>
            today > 0
              ? [`O que ${feminine ? "a" : "o"} `, { b: agent }, " entrega no primeiro dia:"]
              : [feminine ? "A " : "O ", { b: agent }, " ainda espera o seu plano para começar."],
          button: "Contratar os agentes",
        },
      },
    },
  },
  githubLinked: {
    subject: `Uma conta do GitHub foi vinculada à sua conta do ${brand.name}`,
    preheader: "Se não foi você, dá para desvincular por 7 dias.",
    headline: "Uma conta do GitHub foi vinculada",
    body: (login, day, time) => [
      "A conta do GitHub ",
      { b: login },
      ` foi vinculada à sua conta em ${day} às ${time}. Os comentários dela no GitHub agora acordam agentes como se fossem seus.`,
    ],
    notYou:
      "Não foi você? Aperte o botão em até 7 dias. A conta do GitHub é desvinculada e todas as sessões da sua conta são encerradas.",
    button: "Não fui eu",
    small: "Se foi você, não precisa fazer nada.",
    why: `Você recebeu este e-mail porque uma conta do GitHub foi vinculada à sua conta do ${brand.name}.`,
  },
  surface: {
    linked: {
      subject: (surface) => `${surface} foi vinculado à sua conta do ${brand.name}`,
      preheader: "Seu assistente responde você por lá agora. Se não foi você, desvincule.",
      headline: (surface) => `${surface} foi vinculado`,
      body: (surface, display, org) => [
        { b: display },
        ` no ${surface} agora fala com seu assistente em `,
        { b: org },
        ".",
      ],
      notYou: "Não foi você? Desvincule. As mensagens de lá param de chegar à sua conta na hora.",
      button: "Desvincular",
      small: "Se foi você, não precisa fazer nada. Dá para desvincular quando quiser em Configurações.",
      why: (surface) => `Você recebeu este e-mail porque ${surface} foi vinculado à sua conta do ${brand.name}.`,
      picture: "Seu assistente, agora também no seu celular",
    },
    unlinked: {
      subject: (surface) => `${surface} foi desvinculado da sua conta do ${brand.name}`,
      preheader: "A identidade mudou. Vincule de novo em Configurações se foi você.",
      headline: (surface) => `${surface} foi desvinculado`,
      body: (surface, display) => [{ b: display }, ` no ${surface} foi desvinculado porque a identidade mudou.`],
      small: "Vincule de novo em Configurações se foi você.",
      why: (surface) => `Você recebeu este e-mail porque ${surface} estava vinculado à sua conta do ${brand.name}.`,
      picture: "Seu assistente, não mais no seu celular",
    },
    request: {
      subject: (surface) => `Alguém pediu para vincular o ${surface} à sua conta do ${brand.name}`,
      preheader: "Confirme no app só se foi você que pediu agora há pouco.",
      headline: (surface) => `Vincular o ${surface} à sua conta?`,
      body: (surface, display) => [{ b: display }, ` no ${surface} pediu para falar com seu assistente como você.`],
      onlyYou: (surface) =>
        `Confirme só se for você e se você estiver no ${surface} agora. A conversa de lá mostra dois dígitos. Digite os dois no app para vincular.`,
      button: "Abrir o app para confirmar",
      small: "O pedido vale por 10 minutos, com uma tentativa. Se não foi você, ignore este e-mail. Nada é vinculado.",
      why: (surface) =>
        `Você recebeu este e-mail porque alguém no ${surface} pediu para vincular sua conta do ${brand.name}.`,
    },
    shared: {
      subject: (surface) => `Outra conta foi vinculada ao seu ${surface}`,
      preheader: "Seu vínculo continua como antes. Se não foi você, desvincule o seu.",
      headline: (surface) => `Outra conta no seu ${surface}`,
      body: (surface, display) => [
        { b: display },
        ` no ${surface} fala com seu assistente e acaba de ser vinculado a outra conta do ${brand.name} também. Quem escreve de lá escolhe com qual conta fala.`,
      ],
      notYou: "Não foi você? Desvincule o seu. As mensagens de lá param de chegar à sua conta na hora.",
      button: "Desvincular o meu",
      small: "Se foi você, não precisa fazer nada. Seu vínculo continua como antes.",
      why: (surface) => `Você recebeu este e-mail porque ${surface} está vinculado à sua conta do ${brand.name}.`,
    },
    code: {
      preheader: "Digite na conversa para criar sua conta. Vale por 10 minutos.",
      body: (surface, display) => [
        { b: display },
        ` no ${surface} pediu para criar uma conta do ${brand.name} com este endereço. Se é você, digite este código na conversa de lá.`,
      ],
      onlyYou: "Não foi você? Não passe este código para ninguém. Quem digitar fica com uma conta com o seu endereço.",
      small: "Vale por 10 minutos. Se não foi você, ignore este e-mail. Nenhuma conta é criada.",
      why: (surface) =>
        `Você recebeu este e-mail porque alguém no ${surface} digitou este endereço para criar uma conta do ${brand.name}.`,
    },
    codeAccount: {
      preheader: "Digite na conversa para vincular sua conta. Vale por 10 minutos.",
      body: (surface, display) => [
        { b: display },
        ` no ${surface} pediu para falar com seu assistente como você. Se é você, digite este código na conversa de lá. Seu workspace é criado e a conversa fica vinculada a ele.`,
      ],
      onlyYou: "Não foi você? Não passe este código para ninguém. Quem digitar fala com seu assistente como você.",
      small: "Vale por 10 minutos. Se não foi você, ignore este e-mail. Nada é vinculado.",
      why: (surface) =>
        `Você recebeu este e-mail porque alguém no ${surface} pediu para vincular sua conta do ${brand.name}.`,
    },
    unavailable: {
      subject: (surface) => `Seu assistente ainda não pode falar com você no ${surface}`,
      preheader: "Nada foi vinculado. Um admin do seu workspace pode mudar isso.",
      headline: (surface) => `O ${surface} não foi vinculado`,
      body: (surface, display) => [
        { b: display },
        ` no ${surface} pediu para falar com seu assistente como você. Nos seus workspaces, o assistente não está liberado para você, então nada foi vinculado.`,
      ],
      askAdmin:
        "Para usar, peça a um admin do seu workspace para deixar o assistente falar com você. Depois peça de novo na conversa.",
      button: `Abrir o ${brand.name}`,
      small: "Se não foi você, ignore este e-mail.",
      why: (surface) =>
        `Você recebeu este e-mail porque alguém no ${surface} pediu para vincular sua conta do ${brand.name}.`,
      picture: "Seu assistente, ainda não no seu celular",
    },
  },
  supportReply: {
    subject: "Uma resposta ao seu pedido de ajuda",
    preheader: `Sobre a ajuda que você pediu no ${brand.name}.`,
    headline: "Uma resposta ao seu pedido de ajuda",
    answers: {
      received: "Recebemos seu pedido e já estamos vendo.",
      need_more: "Precisamos saber mais para ajudar: o que você estava fazendo, o que esperava e o que aconteceu.",
      resolved: "O que você relatou foi corrigido.",
      handed_over: "Uma pessoa já está com o seu pedido e vai responder a você.",
    },
    from: (host) =>
      host
        ? atHost(`Respondido por quem cuida do servidor do ${brand.name}`, "em", host)
        : `Respondido pelo ${brand.name}.`,
    ai: "Um assistente de IA escreveu esta resposta.",
    reply: (address) => ["Para responder, escreva para ", { mail: address }, "."],
    why: `Você recebeu este e-mail porque pediu ajuda no ${brand.name}.`,
  },
};
