# Faturas em lote, Pix e gestão de faturas

Guia de configuração e de funcionamento das funções acrescentadas em dezembro de 2026.
Vale para quem administra o sistema no escritório e para quem mantém o código.

## 1. Pix nas faturas

### Modalidade: Pix estático

Cada fatura em aberto ganha, na tela e no PDF, um **QR Code Pix** e o código **Pix
Copia e Cola**, com o valor, o beneficiário, a chave e a identificação da cobrança
(TXID). O código segue o padrão BR Code do Banco Central e é gerado pela biblioteca
[`pix-utils`](https://github.com/thalesog/pix-utils) (MIT). Depois de gerado, o
sistema relê o código e confere o CRC, o valor, a chave e o TXID antes de mostrá-lo. Se
algo divergir, ele recusa gerar o QR Code em vez de mostrar um errado.

- **O valor do QR Code é o saldo em aberto.** Sem pagamentos, é o valor da fatura. Com
  pagamento parcial, é o que falta, e a tela e o PDF avisam "saldo em aberto".
- **Fatura paga, cancelada ou sem saldo não mostra QR Code.**
- **A confirmação do pagamento é manual.** Gerar, ver, baixar ou ler o QR Code não muda
  a situação da fatura. Quando o dinheiro aparecer no extrato, alguém registra o
  pagamento na fatura (**Registrar pagamento**: data do recebimento, valor recebido e
  observação).
- **Não há integração com banco**: nenhum webhook, nenhuma baixa automática, nenhuma
  credencial bancária no sistema.

### Como configurar (administrador)

**Configurações → Pix**:

1. **Tipo de chave** e **Chave Pix**. Aceita CPF, CNPJ, e-mail, celular ou chave
   aleatória. O sistema confere os dígitos de CPF e CNPJ e grava o celular no formato
   `+55DDD9XXXXXXXX`. Chave de telefone precisa ser **celular**: o Banco Central não
   registra telefone fixo como chave.
2. **Beneficiário** (até 25 caracteres) e **Cidade** (até 15). O padrão Pix só aceita
   letras sem acento, então a tela mostra exatamente como o texto vai sair no QR Code.
3. Marque **Mostrar o Pix nas faturas** e salve.

Nenhuma variável de ambiente é necessária. A chave Pix não é segredo, porque aparece em
todo QR Code. Desmarcada a opção, os dados ficam guardados como rascunho e nenhuma
fatura mostra QR Code.

### Pix dinâmico (não incluído)

A baixa automática quando o cliente paga exige uma cobrança por fatura registrada num
banco ou PSP com API Pix. Esta versão não traz isso: não havia banco nem credenciais
para integrar, e o sistema não simula confirmação. Para habilitar no futuro, é preciso:

- contratar a API Pix com um banco ou PSP (padrão API Pix do Banco Central, cobrança
  `cob` com TXID por fatura);
- `client_id`, `client_secret` e o **certificado digital** (mTLS) do PSP, guardados
  **só no servidor**, em variáveis de ambiente da Vercel;
- uma URL pública de **webhook** HTTPS registrada no PSP. Ela precisa autenticar a
  chamada (mTLS ou assinatura), conferir TXID, valor e chave recebedora, e ignorar
  avisos repetidos pelo `endToEndId`.

## 2. Emissão de faturas em lote

**Faturas → Gerar faturas em lote** (somente administrador).

1. **Parâmetros**:
   - **Competência**: o mês da cobrança.
   - **Vencimento**: data fixa, ou o dia de vencimento de cada contrato num mês
     escolhido. Dia 31 vira o último dia nos meses curtos.
   - **Descrição**: opcional. Em branco, cada fatura sai com o serviço do contrato e a
     competência (ex.: "Contabilidade mensal — competência 12/2026"). Preenchida, o
     mesmo texto vai em todas; dá para ajustar linha a linha na prévia.
   - **Quem entra no lote**: **Todos os clientes** (padrão) ou **Escolher clientes ou
     contratos**, que abre os filtros por cliente, contrato e texto.
2. **Prévia**: uma linha por contrato ativo, de cliente ativo, vigente na competência,
   com o valor do contrato já preenchido. Valor, descrição e vencimento podem ser
   ajustados linha a linha. O rodapé mostra a quantidade e o total das linhas marcadas.
3. **Revisar e emitir**: a confirmação repete quantidade, total, competência e
   vencimentos. A opção **Baixar os PDFs de todas num arquivo ZIP ao terminar** já vem
   ligada: o arquivo desce sozinho quando a última fatura é gerada.
4. **Acompanhamento**: as faturas são geradas em seguida, com barra de progresso, e o
   resultado de cada cobrança aparece como **Gerada**, **Ignorada** ou **Com erro**,
   junto com o motivo.
5. **Repetir as que falharam** reprocessa só os itens com erro.
6. **Baixar PDFs (ZIP)** junta os PDFs das faturas geradas, a qualquer momento depois da
   emissão; também há o PDF de cada fatura.

### Proteções contra cobrança em dobro

- **Contrato + competência é único.** O banco de dados recusa uma segunda fatura ativa
  do mesmo contrato na mesma competência, seja ela emitida em lote, à mão, com duplo
  clique, em duas abas ou repetindo depois de uma falha. Cancelar a fatura libera a
  competência.
- **Faturas sem competência.** As faturas emitidas antes desta versão não têm
  competência. Para não cobrar o mesmo mês de novo, uma fatura ativa do mesmo contrato,
  sem competência, com emissão ou vencimento no mês, aparece na prévia como **possível
  duplicidade** e o lote não emite aquela cobrança. Se ela for de outro mês, edite-a,
  informe a competência correta e gere a prévia de novo.
- **Reenvio do mesmo pedido.** Cada confirmação tem uma chave única. Reenviar o mesmo
  pedido devolve o lote já criado, e um reenvio com itens diferentes é recusado.
- **Numeração.** Cada fatura recebe um número único `FAT-AAAA-NNNNN`, reservado dentro da
  transação que a cria.

### Limites da Vercel

A função da API tem no máximo **30 s** por requisição e **4,5 MB** de resposta. Por isso:

- o lote é gravado primeiro, com um item por cobrança, e processado em pedaços de no
  máximo ~8 s cada. A tela chama o próximo pedaço até acabar;
- cada fatura é criada numa transação própria. Se a função cair no meio, nada fica pela
  metade: a próxima chamada continua de onde parou;
- fechar a aba só pausa. Para retomar, abra o lote em **Faturas → Lotes emitidos** e
  clique em **Continuar processamento**;
- o ZIP é baixado em partes de até 3,5 MB (ou 25 PDFs) e montado num arquivo só no
  navegador.

O limite é de 500 cobranças por lote. Com mais contratos do que isso, a prévia traz
primeiro os que ainda faltam cobrar e informa quantos ficaram de fora: emita o lote e gere a
prévia de novo para os restantes.

## 3. Gestão das faturas

- **Situações**: pendente, paga, vencida (pendente com vencimento no passado, calculada
  todo dia) e cancelada, cada uma com o seu selo.
- **Filtros**: busca, situação, cliente, contrato, **competência**, período de emissão,
  período de vencimento e faixa de valor.
- **Totais das faturas filtradas**: a receber, vencido, recebido e faturado.
- **Histórico de cada fatura**: emissão (com o lote, quando houver), cada campo alterado,
  cancelamento, reabertura, pagamento registrado, estorno e quitação, sempre com autor e
  data.
- **Dados da emissão preservados.** A fatura guarda uma cópia do nome, documento e
  endereço do cliente e do número e serviço do contrato no momento da emissão. O PDF e a
  ficha usam essa cópia: editar o cadastro depois não altera faturas já emitidas. As
  faturas que já existiam receberam a cópia do cadastro do dia da atualização.

## 4. Permissões

| Ação | Administrador | Funcionário |
|---|---|---|
| Ver faturas, PDF, Pix, histórico e totais | sim | sim |
| Emitir e editar fatura individual | sim | se permitido¹ |
| Registrar pagamento (baixa manual) | sim | se permitido¹ |
| Cancelar, reabrir, estornar, excluir | sim | não |
| Emissão em lote | sim | não |
| Configurar Pix e permissões | sim | não |

¹ **Configurações → Permissões**. As duas opções começam ligadas, mantendo o que o
funcionário já podia fazer. Desligadas, a API recusa a operação, e não apenas esconde o
botão.

## 5. Banco de dados e publicação

A migração `20261221120000_invoice_batches_pix_snapshots`:

- só acrescenta tabelas e colunas. Nenhuma fatura muda de número, valor, data ou
  situação;
- preenche a cópia dos dados do cliente nas faturas existentes;
- deixa a competência das faturas antigas em branco, pelo motivo explicado na seção 2;
- liga a segurança por linha (RLS) nas tabelas novas, como nas demais.

O push na `main` faz a Vercel rodar `prisma migrate deploy` no Supabase. Nenhuma variável
de ambiente nova é necessária.

**Publique num horário sem uso do sistema.** A migração roda durante o build, um pouco
antes de a versão nova entrar no ar, e torna obrigatória a cópia dos dados do cliente. Nesse
intervalo a versão antiga ainda atende, mas não consegue criar faturas. Pelo mesmo motivo,
não volte só o código para uma versão anterior depois de publicar: ela também não
conseguiria emitir. Consultas e PDFs não são afetados.

## 6. Testes automatizados

```bash
npm run test --prefix backend    # API, regras, Pix (inclui a leitura do QR Code), PDF, lote
npm run test --prefix frontend   # telas: lote, Pix, filtros, totais, permissões
```

Os testes do backend rodam num PostgreSQL de verdade, num banco `<nome>_test`; veja
`backend/vitest.config.ts`.
