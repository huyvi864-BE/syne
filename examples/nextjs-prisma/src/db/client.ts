export interface DbClient {
  query: (sql: string) => Promise<unknown[]>;
}

export const db: DbClient = {
  async query() {
    return [];
  },
};
