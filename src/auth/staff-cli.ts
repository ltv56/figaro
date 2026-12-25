import { existsSync } from 'node:fs';
import { runStaffCreate } from './staff-create.js';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

try {
  const user = await runStaffCreate(process.argv.slice(2), process.env);
  console.log(`Created ${user.role} account ${user.email} (${user.id})`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
