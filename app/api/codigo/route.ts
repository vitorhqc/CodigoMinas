import { NextRequest, NextResponse } from "next/server";
import firebird from "node-firebird"

const dboptions : firebird.Options = {

    host : process.env.host,
    port : Number(process.env.fbport),
    database : process.env.databaseKingHost,
    user : process.env.user,
    password : process.env.password,
    lowercase_keys : (process.env.lowercase_keys == 'true'),
    role : process.env.role,
    pageSize : Number(process.env.pageSize),
    retryConnectionInterval: Number(process.env.retryConnectionInterval),
    blobAsText : (process.env.blobAsText == 'true'),
    encoding : process.env.encoding as firebird.SupportedCharacterSet,

};

// Limite de dias em atraso permitido para gerar o código
const MAX_DIAS_ATRASO = 25;
// Tempo máximo para conectar no banco antes de desistir
const CONNECTION_TIMEOUT_MS = 15000;

/**
 * Códigos de erro retornados pela API.
 * O front usa o campo `erro` para decidir qual mensagem mostrar.
 */
export type CodigoErro =
  | 'PARAMETROS_INVALIDOS'
  | 'CLIENTE_NAO_ENCONTRADO'
  | 'CLIENTE_BLOQUEADO'
  | 'DADOS_CLIENTE_INVALIDOS'
  | 'CONFIG_BANCO'
  | 'CONEXAO_BANCO'
  | 'CONSULTA_BANCO'
  | 'ERRO_INTERNO';

export type RespostaCodigo =
  | { ok: true; codigo: string }
  | { ok: false; erro: CodigoErro; mensagem: string; detalhe?: string };

class ApiError extends Error {
  constructor(
    public status: number,
    public erro: CodigoErro,
    mensagem: string,
    public causa?: unknown,
  ) {
    super(mensagem);
  }
}

function erroResponse(e: ApiError) {
  // Log completo no servidor (aparece no terminal / logs da hospedagem)
  console.error(`[api/codigo] ${e.erro} (${e.status}): ${e.message}`, e.causa ?? '');

  const body: RespostaCodigo = { ok: false, erro: e.erro, mensagem: e.message };

  // Em desenvolvimento devolve o detalhe técnico para facilitar o debug.
  // Em produção não expõe mensagens do banco para o usuário final.
  if (process.env.NODE_ENV !== 'production' && e.causa) {
    body.detalhe = e.causa instanceof Error ? e.causa.message : String(e.causa);
  }

  return NextResponse.json(body, { status: e.status });
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const sigla = (searchParams.get('sigla') ?? '').trim().toUpperCase();
    const cpfcnpj = (searchParams.get('cpfcnpj') ?? '').replace(/\D/g, '');

    // Valida antes de abrir conexão com o banco
    if (!sigla || !cpfcnpj) {
      throw new ApiError(400, 'PARAMETROS_INVALIDOS', 'Sigla e CPF/CNPJ são obrigatórios.');
    }
    if (!/^[A-Z]{3}$/.test(sigla)) {
      throw new ApiError(400, 'PARAMETROS_INVALIDOS', 'A sigla deve conter exatamente 3 letras.');
    }
    if (cpfcnpj.length !== 11 && cpfcnpj.length !== 14) {
      throw new ApiError(400, 'PARAMETROS_INVALIDOS', 'O CPF deve ter 11 dígitos e o CNPJ 14 dígitos.');
    }

    validarConfiguracao();

    const db = await getConnection();
    let clientes: ClienteRow[];
    try {
      clientes = await QueryClienteCodigo(db, sigla, cpfcnpj);
    } finally {
      db.detach(); // Sempre fecha a conexão, mesmo com erro
    }

    if (clientes.length === 0) {
      throw new ApiError(404, 'CLIENTE_NAO_ENCONTRADO', 'Cliente não encontrado. Confira a sigla e o CPF/CNPJ.');
    }
    if (clientes.length > 1) {
      console.warn(`[api/codigo] ${clientes.length} clientes encontrados para a sigla ${sigla}; usando o primeiro.`);
    }

    const cliente = clientes[0];
    const siglaCliente = String(cliente.sigla ?? '').trim();
    const diasAtraso = Number(cliente.diasatraso ?? 0);

    if (siglaCliente.length < 3) {
      throw new ApiError(500, 'DADOS_CLIENTE_INVALIDOS', 'Cadastro do cliente com sigla inválida.', `SIGLA retornada: "${siglaCliente}"`);
    }
    if (Number.isNaN(diasAtraso)) {
      throw new ApiError(500, 'DADOS_CLIENTE_INVALIDOS', 'Cadastro do cliente com dias de atraso inválido.', `DIASATRASO retornado: "${cliente.diasatraso}"`);
    }
    if (diasAtraso > MAX_DIAS_ATRASO) {
      throw new ApiError(403, 'CLIENTE_BLOQUEADO', 'Cliente não permitido!');
    }
    /*else if (diasAtraso == 1 || diasAtraso == 2) {
      const today = new Date();
      if (!(today.getDay() == 0 || today.getDay() == 1)) {
        throw new ApiError(403, 'CLIENTE_BLOQUEADO', 'Cliente não permitido!');
      }
    }*/

    const dataExp = getFutureBusinessDate();
    const CodProt = gerarCodProt(siglaCliente, dataExp);
    const body: RespostaCodigo = { ok: true, codigo: CodProt };
    return NextResponse.json(body);
  } catch (err) {
    if (err instanceof ApiError) return erroResponse(err);
    return erroResponse(new ApiError(500, 'ERRO_INTERNO', 'Erro inesperado ao gerar o código.', err));
  }
}

function validarConfiguracao() {
  const obrigatorias = ['host', 'fbport', 'databaseKingHost', 'user', 'password'];
  const faltando = obrigatorias.filter((k) => !process.env[k]);
  if (faltando.length > 0 || Number.isNaN(dboptions.port)) {
    throw new ApiError(500, 'CONFIG_BANCO', 'Configuração do banco de dados incompleta no servidor.',
      `Variáveis ausentes/invalidas: ${faltando.join(', ') || 'fbport'}`);
  }
}

function getConnection(): Promise<firebird.Database> {
  return new Promise((resolve, reject) => {
    let finalizado = false;

    const timer = setTimeout(() => {
      finalizado = true;
      reject(new ApiError(503, 'CONEXAO_BANCO', 'Tempo esgotado ao conectar no banco de dados.',
        `Sem resposta de ${dboptions.host}:${dboptions.port} em ${CONNECTION_TIMEOUT_MS}ms`));
    }, CONNECTION_TIMEOUT_MS);

    firebird.attach(dboptions, (err, db) => {
      clearTimeout(timer);
      if (finalizado) {
        // Conexão chegou depois do timeout: fecha para não vazar
        if (!err && db) db.detach();
        return;
      }
      finalizado = true;
      if (err) return reject(new ApiError(503, 'CONEXAO_BANCO', 'Não foi possível conectar ao banco de dados.', err));
      resolve(db);
    });
  });
}

type ClienteRow = { sigla?: string; diasatraso?: number | null };

// Remove pontuação do CPF/CNPJ gravado no banco para comparar só os dígitos
const SO_DIGITOS = (coluna: string) =>
  `REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(${coluna}, ''), '.', ''), '-', ''), '/', ''), ' ', '')`;

function QueryClienteCodigo(db: firebird.Database, sigla: string, cpfcnpj: string): Promise<ClienteRow[]> {
  return new Promise((resolve, reject) => {
    // Comparação EXATA (antes era LIKE '%...%', que aceitava CPF/CNPJ parcial).
    // Os parâmetros têm CAST explícito: sem ele o Firebird assume para o "?" o
    // tamanho da coluna comparada (ex.: CPF menor que 14), e um CNPJ de 14
    // dígitos gera "string right truncation" (SQL error -303).
    const sql = `
      SELECT TRIM(SIGLA) AS SIGLA, DIASATRASO
        FROM CLF_CLIENTES
       WHERE UPPER(TRIM(SIGLA)) = CAST(? AS VARCHAR(20))
         AND (${SO_DIGITOS('CPF')} = CAST(? AS VARCHAR(20))
              OR ${SO_DIGITOS('CNPJ')} = CAST(? AS VARCHAR(20)))`;
    const params = [sigla, cpfcnpj, cpfcnpj];

    db.query(sql, params, (err, result) => {
      if (err) return reject(new ApiError(500, 'CONSULTA_BANCO', 'Erro ao consultar o cliente no banco de dados.', err));
      resolve((result ?? []) as ClienteRow[]);
    });
  });
}

function gerarCodProt(sigla: string, dataExp: Date): string {
  const msigla = sigla;
  const vsigla = msigla.charCodeAt(0) + msigla.charCodeAt(1) + msigla.charCodeAt(2) - 192;

  const day = dataExp.getDate().toString().padStart(2, '0');
  const month = (dataExp.getMonth() + 1).toString().padStart(2, '0');
  const year = dataExp.getFullYear().toString().slice(-2);

  const xdt =
    (parseInt(month) + vsigla + 2).toString().padStart(2, '0') +
    (parseInt(year) + vsigla).toString().padStart(2, '0') +
    (parseInt(day) + vsigla + 1).toString().padStart(2, '0');

  let letras = "ACEGIKMOQSUXZBDFHJLNPRTVYWAVCEGIKMOQSUXZBDFHJLNPRTVYWAJCEGIKMOQSUXZBDFHJLNPRTVYWATCEGIKMOQSUXZBDFHJLNPRTVYWA";
  letras += letras;

  const hoje = new Date();
  const soma_extra = hoje.getDate() + (hoje.getMonth() + 1) + (hoje.getFullYear() % 100);

  const xdtInt = parseInt(xdt);
  let mse = (xdtInt * (77 + soma_extra)).toString().padStart(8, '0');

  const somatorioData = parseInt(year) + parseInt(month) + parseInt(day);

  mse =
    mse.substring(0, 3) +
    letras.charAt(msigla.charCodeAt(0) + somatorioData - 1) +
    mse.substring(3, 6) +
    letras.charAt(msigla.charCodeAt(1) + somatorioData - 1) +
    mse.substring(6, 8) +
    letras.charAt(msigla.charCodeAt(2) + somatorioData - 1);

  return mse;
}

function getFutureBusinessDate(): Date {
  const today = new Date();
  const future = new Date(today);

  // Adiciona um mês
  future.setMonth(future.getMonth() + 1);

  // Corrige se o novo mês "pular" para dois meses à frente (ex: 31 jan + 1 mês = 3 mar)
  while (future.getMonth() !== (today.getMonth() + 1) % 12) {
      future.setDate(future.getDate() - 1);
  }

  // Se cair no sábado (6), avança para segunda (8)
  if (future.getDay() === 6) {
      future.setDate(future.getDate() + 2);
  }

  // Se cair no domingo (0), avança para segunda (1)
  else if (future.getDay() === 0) {
      future.setDate(future.getDate() + 1);
  }

  return future;
}
