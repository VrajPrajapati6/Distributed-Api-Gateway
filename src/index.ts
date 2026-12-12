import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGatewayConfigFromFile } from './config/loader.js';
import { GatewayServer } from './core/server.js';

async function main(): Promise<void> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const defaultConfigPath = path.resolve(currentDir, '../config/routes.json');
  const configPath = process.env.GATEWAY_CONFIG ?? defaultConfigPath;

  const config = await loadGatewayConfigFromFile(configPath);
  const gateway = new GatewayServer({
    config,
    configLoader: () => loadGatewayConfigFromFile(configPath),
  });

  await gateway.start();

  const shutdown = async (signal: string) => {
    gateway.logger.info(`Received ${signal}, initiating graceful shutdown`);
    await gateway.stop();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`Failed to start API Gateway: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
