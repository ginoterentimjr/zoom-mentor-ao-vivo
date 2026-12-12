# Mentor ao vivo

Robô de chat do Zoom para os cursos de Gino Terentim (Rethinking Learning).

O robô entra na reunião como um participante visível, lê o chat e responde às dúvidas de conteúdo com base no **caderno** de cada curso. Quando a dúvida não está no caderno, ou trata de nota, certificado, prazo ou assunto pessoal, ele não inventa: deixa para o professor e marca a pergunta no painel.

- **Painel:** https://zoom-mentor-ao-vivo.gino-bd3.workers.dev
- **Ativo:** o robô responde. **Inativo:** o robô fica na reunião só registrando.
- **Auditoria:** cada mensagem do chat fica gravada com a decisão do robô (respondida, para o professor, ignorada), a resposta, a hora, o modelo e os tokens. Exportação em CSV por sessão.

## Como funciona

```
Chat do Zoom → robô da Recall.ai → /webhook/recall/ (Cloudflare Worker)
            → Claude (caderno do curso + conversa recente) → decisão
            → resposta publicada no chat pelo robô → tudo gravado no D1
```

| Peça | Onde fica |
|---|---|
| Serviço e painel | Cloudflare Worker `zoom-mentor-ao-vivo` (este repositório; deploy automático a cada push na `main`) |
| Banco | Cloudflare D1 `zoom-mentor-ao-vivo` (cursos, sessões, mensagens, eventos) |
| Robô na reunião | Recall.ai, região `us-east-1` (US$ 0,50 por hora de robô na reunião) |
| Respostas | API da Anthropic, modelo escolhido por curso (padrão `claude-sonnet-5-5`) |

## Chaves

Ficam só nos segredos do Worker, na Cloudflare (Workers & Pages → zoom-mentor-ao-vivo → Settings → Variables and Secrets). Nunca entram neste repositório.

| Segredo | O que é |
|---|---|
| `RECALL_API_KEY` | chave da API da Recall.ai (Developers → API Keys) |
| `RECALL_WEBHOOK_SECRET` | Verification Secret da Recall (`whsec_...`), confere que as mensagens vieram mesmo da Recall |
| `ANTHROPIC_API_KEY` | chave da API da Claude |
| `PAINEL_SENHA` | senha do painel. Esqueceu? Troque o valor na Cloudflare: as sessões antigas caem e a nova senha passa a valer. |

## Uso numa aula

1. No painel, crie o curso (nome, sigla, nome do robô) e carregue o caderno.
2. Cole o link da reunião do Zoom e clique em **Colocar o robô na reunião**.
3. Se a reunião tiver sala de espera, admita o robô no Zoom.
4. Ligue **Ativo** quando quiser que ele responda; desligue quando você assumir o chat.
5. Ao final, **Tirar o robô da reunião** (ou ele sai sozinho quando a reunião termina).

## Desenvolvimento

```
npm run teste   # teste ponta a ponta com banco SQLite e Recall e Claude simuladas
```

O esquema do banco é criado pelo próprio Worker na primeira chamada.

## Skill

A pasta `skill/` traz a skill `mentor-ao-vivo`, que ensina Claude a comandar o robô pelo painel ("ativa o robô do PSPO", "carrega o caderno", "o que ficou para mim?").
