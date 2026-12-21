import { connectDatabase, disconnectDatabase } from '../src/config/database';
import { connectElasticSearch, disconnectElasticSearch } from '../src/config/elasticsearch';

async function main(): Promise<void> {
  await connectDatabase();
  try {
    // connectElasticSearch ensures the index mapping exists and rebuilds it
    // from all currently approved sellers and active seller services.
    await connectElasticSearch();
    console.info('Store search index rebuilt successfully.');
  } finally {
    await Promise.allSettled([disconnectElasticSearch(), disconnectDatabase()]);
  }
}

void main().catch((error: unknown) => {
  console.error('Store search index rebuild failed:', error);
  process.exitCode = 1;
});
