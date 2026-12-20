import pg, { Pool, type CustomTypesConfig } from 'pg';

const INT8_OID = pg.types.builtins.INT8;

export function parseInt8(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new RangeError(`int8 value exceeds JS safe integer range: ${value}`);
  }
  return parsed;
}

// Scoped to the app pool so global pg.types stays untouched for libraries like pg-boss.
const appPoolTypes: CustomTypesConfig = {
  getTypeParser(oid, format) {
    if (oid === INT8_OID) {
      return parseInt8 as unknown as ReturnType<typeof pg.types.getTypeParser>;
    }
    return pg.types.getTypeParser(oid, format);
  },
};

function attachPoolErrorHandler(pool: Pool, label: string): Pool {
  pool.on('error', (err) => {
    console.error(`[pg-pool:${label}] idle client error:`, err.message);
  });
  return pool;
}

export function createAppPool(
  connectionString: string,
  options?: { max?: number },
): Pool {
  return attachPoolErrorHandler(
    new Pool({
      connectionString,
      max: options?.max,
      types: appPoolTypes,
    }),
    'app',
  );
}

export function createOwnerPool(
  connectionString: string,
  options?: { max?: number },
): Pool {
  return attachPoolErrorHandler(
    new Pool({
      connectionString,
      max: options?.max,
    }),
    'owner',
  );
}
