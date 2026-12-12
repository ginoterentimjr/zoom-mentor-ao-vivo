---
name: mentor-ao-vivo
description: Comanda o Mentor ao vivo, o robô de chat do Zoom de Gino: cria curso, carrega caderno, coloca ou tira o robô da reunião, ativa ou desativa e mostra a auditoria.
---

# Mentor ao vivo

O Mentor ao vivo é o robô de chat do Zoom dos cursos de Gino Terentim. Ele entra na reunião como participante visível ("Mentor [SIGLA] (IA)"), lê o chat e responde às dúvidas de conteúdo com base no **caderno** do curso. O que o caderno não cobre, ele deixa para Gino e marca no painel.

- **Painel:** https://zoom-mentor-ao-vivo.gino-bd3.workers.dev
- **Código:** repositório `ginoterentimjr/zoom-mentor-ao-vivo` (deploy automático na Cloudflare a cada push na `main`)
- **Peças:** Cloudflare Worker `zoom-mentor-ao-vivo` e banco D1 de mesmo nome; Recall.ai na região `us-east-1`; API da Claude.

Toda a conversa com Gino é em português, tratando-o por "você".

## Quando usar

- "Ativa o robô do PSPO", "desliga o robô", "deixa o robô inativo, eu assumo o chat".
- "Coloca o robô na reunião", "o link do Zoom é este", "tira o robô".
- "Cria um curso novo no robô", "carrega estes arquivos no robô do curso X", "atualiza o caderno".
- "O que o robô respondeu hoje?", "quais perguntas ficaram para mim?", "me mostra a auditoria".

## Como agir

Gino prefere o Chrome dele. Use Claude in Chrome no perfil **gino@ginoterentim.com** (o perfil com a foto dele; o de ícone branco é o "Contato"). Quando houver mais de um navegador conectado, descubra sozinho qual é o perfil certo pelo que está logado, sem perguntar "Browser 1 ou 2".

1. Abra o painel numa aba nova. O painel deixa uma sessão de 90 dias no Chrome.
2. Se aparecer a tela de senha, **não digite a senha**: peça a Gino que entre (o Chrome dele preenche sozinho).
3. Faça a ação pelo painel e confira o resultado na própria tela.

A API do painel usa o mesmo cookie de sessão. Quando a ação for repetitiva, chame-a pelo `javascript_tool` na aba do painel (`fetch` na mesma origem), nunca com senha no código:

| Ação | Chamada |
|---|---|
| Listar cursos | `GET /api/cursos` |
| Criar curso | `POST /api/cursos` `{nome, sigla, nome_robo?, zoom_link?}` |
| Ver curso, sessões e eventos | `GET /api/cursos/{id}` |
| Ativar ou desativar | `PATCH /api/cursos/{id}` `{modo: "ativo" \| "inativo", origem: "Claude"}` |
| Trocar link, nome do robô, modelo, mensagem de entrada | `PATCH /api/cursos/{id}` `{zoom_link, nome_robo, modelo, mensagem_entrada, avisar_professor}` |
| Carregar caderno | `PUT /api/cursos/{id}/caderno` `{caderno, origem: "Claude"}` |
| Colocar o robô na reunião | `POST /api/cursos/{id}/entrar` `{zoom_link?}` |
| Tirar o robô | `POST /api/sessoes/{sessao_id}/sair` |
| Conversa e auditoria | `GET /api/sessoes/{sessao_id}/mensagens` |
| Planilha da sessão | `/api/sessoes/{sessao_id}/auditoria.csv` |

## Regras

- **Colocar o robô na reunião** gera custo (US$ 0,50 por hora na Recall) e um participante novo na aula. Só faça quando Gino pedir, com o link que ele der ou o que já está cadastrado. Confirme o curso e o link em uma frase.
- **Ativar** faz o robô falar com a turma. Só ative quando Gino pedir. Desativar pode ser feito sempre que ele pedir, sem confirmar.
- Se Gino estiver apresentando no Mac, peça licença antes de abrir abas ou tomar o mouse.
- Se a reunião tiver sala de espera, avise Gino para admitir o robô no Zoom.
- Nunca leia, copie, cole ou guarde as chaves (`RECALL_API_KEY`, `RECALL_WEBHOOK_SECRET`, `ANTHROPIC_API_KEY`, `PAINEL_SENHA`). Elas ficam só nos segredos do Worker na Cloudflare. Senha esquecida: Gino troca o valor de `PAINEL_SENHA` na Cloudflare.

## O caderno do curso

O caderno é tudo o que o robô sabe. Ele só responde o que o caderno sustenta.

1. **Fontes:** slides, apostila, roteiro, transcrições das aulas e as obras que Gino indicar (Biblioteca do calibre, pasta do curso no Dropbox). Leia o capítulo pertinente, não o livro inteiro.
2. **Escreva com as palavras da casa**, sem reproduzir trechos longos. Partes do caderno:
   - conceitos e definições, com autor e obra;
   - termos exatos do curso (no PSM e no PSPO, os termos do Scrum Guide: Product Owner, Product Backlog, Sprint Goal, Increment, Definition of Done);
   - as dúvidas mais frequentes da turma, com a resposta curta;
   - o que é assunto do professor (avaliação, certificado, prazos, prova), para o robô encaminhar;
   - regras da turma (horários, intervalos, materiais), se Gino quiser que o robô responda isso.
3. **Tamanho:** até cerca de 150 mil caracteres. Acima disso as respostas ficam mais lentas e caras.
4. **Validação:** mostre o caderno a Gino antes de carregar. Nada entra sem o de acordo dele. Guarde a versão na pasta do curso no Dropbox, com versão no nome.

## Antes de uma turma

1. Curso criado, caderno validado e carregado, link do Zoom cadastrado.
2. Teste numa reunião de Gino: colocar o robô, admitir, mandar uma dúvida coberta, uma fora do caderno e um "bom dia"; conferir as decisões na aba Conversa; testar Inativo; tirar o robô.
3. Confirme a mensagem de entrada do robô (aba Configuração).

## Problemas comuns

| Sintoma | O que fazer |
|---|---|
| Robô fica em "Entrando" ou "Sala de espera" | Admitir o robô no Zoom; conferir se a reunião aceita participantes externos. |
| Robô na reunião, mas o chat não chega | Conferir se o chat do Zoom está liberado para todos; ver o Registro do curso. |
| Mensagens com decisão "Erro" | Ver o motivo na Auditoria; chave da Claude vencida ou modelo indisponível. |
| Painel pede senha toda hora | A sessão dura 90 dias; trocar a `PAINEL_SENHA` derruba todas as sessões. |
