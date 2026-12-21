import { Client, type estypes } from '@elastic/elasticsearch';
import { prisma } from './database';
import { env } from './env';
import { logger } from './logger';

export const STORE_SEARCH_INDEX = 'prinzex-stores-v1';

export interface StoreSearchService {
  serviceId: string;
  serviceName: string;
  categoryId: string;
  categoryName: string;
  basePrice: number;
  unit: string;
}

export interface StoreSearchDocument {
  sellerId: string;
  storeName: string;
  city: string;
  description: string | null;
  averageRating: number;
  totalOrders: number;
  minPrice: number | null;
  location?: { lat: number; lon: number };
  services: StoreSearchService[];
}

export interface StoreSearchInput {
  q: string;
  city?: string;
  minRating?: number;
  categoryIds?: string[];
  sort?: 'relevance' | 'rating' | 'distance' | 'price_asc' | 'price_desc';
  lat?: number;
  lng?: number;
  page?: number;
  limit?: number;
}

export interface StoreSearchHit {
  document: StoreSearchDocument;
  score: number | null;
}

export interface StoreSearchResult {
  hits: StoreSearchHit[];
  total: number;
}

const client = new Client({ node: env.ELASTICSEARCH_URL });

const mappings: estypes.MappingTypeMapping = {
  properties: {
    sellerId: { type: 'keyword' },
    storeName: { type: 'text', fields: { keyword: { type: 'keyword' } } },
    city: { type: 'text', fields: { keyword: { type: 'keyword' } } },
    description: { type: 'text' },
    averageRating: { type: 'float' },
    totalOrders: { type: 'integer' },
    minPrice: { type: 'float' },
    location: { type: 'geo_point' },
    services: {
      type: 'nested',
      properties: {
        serviceId: { type: 'keyword' },
        serviceName: { type: 'text', fields: { keyword: { type: 'keyword' } } },
        categoryId: { type: 'keyword' },
        categoryName: { type: 'text', fields: { keyword: { type: 'keyword' } } },
        basePrice: { type: 'float' },
        unit: { type: 'keyword' },
      },
    },
  },
};

export async function connectElasticSearch(): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    try {
      await client.ping();
      lastError = undefined;
      break;
    } catch (error) {
      lastError = error;
      if (attempt === 12) break;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  if (lastError) throw lastError;

  const exists = await client.indices.exists({ index: STORE_SEARCH_INDEX });
  if (!exists) {
    await client.indices.create({ index: STORE_SEARCH_INDEX, mappings });
  }
  await reindexApprovedStores();
  logger.info('Elasticsearch connected and store index refreshed', {
    index: STORE_SEARCH_INDEX,
    node: env.ELASTICSEARCH_URL,
  });
}

export async function disconnectElasticSearch(): Promise<void> {
  await client.close();
}

/** Rebuild the public store search index from the source-of-truth PostgreSQL data. */
export async function reindexApprovedStores(): Promise<number> {
  const exists = await client.indices.exists({ index: STORE_SEARCH_INDEX });
  if (!exists) {
    await client.indices.create({ index: STORE_SEARCH_INDEX, mappings });
  } else {
    await client.deleteByQuery({
      index: STORE_SEARCH_INDEX,
      query: { match_all: {} },
      refresh: true,
      conflicts: 'proceed',
    });
  }

  const pageSize = 500;
  let offset = 0;
  let indexed = 0;
  for (;;) {
    const sellers = await prisma.seller.findMany({
      where: { status: 'APPROVED' },
      orderBy: { id: 'asc' },
      skip: offset,
      take: pageSize,
      select: {
        id: true,
        storeName: true,
        city: true,
        description: true,
        averageRating: true,
        totalOrders: true,
        lat: true,
        lng: true,
        services: {
          where: { isActive: true },
          select: {
            serviceId: true,
            serviceName: true,
            categoryId: true,
            categoryName: true,
            basePrice: true,
            unit: true,
          },
        },
      },
    });
    if (sellers.length === 0) break;

    const operations = sellers.flatMap((seller: Parameters<typeof toSearchDocument>[0]) => [
      { index: { _index: STORE_SEARCH_INDEX, _id: seller.id } },
      toSearchDocument(seller),
    ]);
    const response = await client.bulk({ refresh: false, operations });
    if (response.errors) {
      const failed = response.items.filter((item) => item.index?.error);
      throw new Error(`Elasticsearch bulk indexing failed for ${failed.length} store(s)`);
    }

    indexed += sellers.length;
    offset += sellers.length;
  }
  await client.indices.refresh({ index: STORE_SEARCH_INDEX });
  return indexed;
}

/** Keep an individual seller in sync after profile/service/approval mutations. */
export async function syncSellerSearchDocument(sellerId: string): Promise<void> {
  try {
    const seller = await prisma.seller.findUnique({
      where: { id: sellerId },
      select: {
        id: true,
        status: true,
        storeName: true,
        city: true,
        description: true,
        averageRating: true,
        totalOrders: true,
        lat: true,
        lng: true,
        services: {
          where: { isActive: true },
          select: {
            serviceId: true,
            serviceName: true,
            categoryId: true,
            categoryName: true,
            basePrice: true,
            unit: true,
          },
        },
      },
    });
    if (!seller || seller.status !== 'APPROVED') {
      await client.delete({ index: STORE_SEARCH_INDEX, id: sellerId, refresh: 'wait_for' }).catch((error: unknown) => {
        if (!isNotFound(error)) throw error;
      });
      return;
    }

    await client.index({
      index: STORE_SEARCH_INDEX,
      id: seller.id,
      document: toSearchDocument(seller),
      refresh: 'wait_for',
    });
  } catch (error) {
    logger.error('Failed to sync store search document', {
      sellerId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function searchStores(input: StoreSearchInput): Promise<StoreSearchResult> {
  const filters: estypes.QueryDslQueryContainer[] = [];
  if (input.city) filters.push({ match: { city: { query: input.city, operator: 'and', fuzziness: 'AUTO' } } });
  if (input.minRating !== undefined) filters.push({ range: { averageRating: { gte: input.minRating } } });
  for (const categoryId of input.categoryIds ?? []) {
    filters.push({
      nested: {
        path: 'services',
        query: { term: { 'services.categoryId': categoryId } },
      },
    });
  }

  const query: estypes.QueryDslQueryContainer = {
    bool: {
      must: [
        {
          bool: {
            should: [
              {
                multi_match: {
                  query: input.q,
                  fields: ['storeName^4', 'description^1.5'],
                  type: 'best_fields',
                  fuzziness: 'AUTO',
                },
              },
              {
                nested: {
                  path: 'services',
                  query: {
                    multi_match: {
                      query: input.q,
                      fields: ['services.serviceName^3', 'services.categoryName^2'],
                      type: 'best_fields',
                      fuzziness: 'AUTO',
                    },
                  },
                },
              },
            ],
            minimum_should_match: 1,
          },
        },
      ],
      filter: filters,
    },
  };

  const sort = getSort(input);
  const response = await client.search<StoreSearchDocument>({
    index: STORE_SEARCH_INDEX,
    query,
    sort,
    from: ((input.page ?? 1) - 1) * (input.limit ?? 20),
    size: input.limit ?? 20,
    track_total_hits: true,
  });
  const total = typeof response.hits.total === 'number' ? response.hits.total : response.hits.total?.value ?? 0;
  return {
    total,
    hits: response.hits.hits.flatMap((hit) =>
      hit._source ? [{ document: hit._source, score: hit._score ?? null }] : [],
    ),
  };
}

export async function searchStoreSuggestions(
  q: string,
  city?: string,
): Promise<{ stores: StoreSearchHit[]; services: StoreSearchHit[] }> {
  const cityFilter: estypes.QueryDslQueryContainer[] = city ? [{ match_phrase: { city } }] : [];
  const [storeResponse, serviceResponse] = await Promise.all([
    client.search<StoreSearchDocument>({
      index: STORE_SEARCH_INDEX,
      query: {
        bool: {
          must: [{ match: { storeName: { query: q, fuzziness: 'AUTO' } } }],
          filter: cityFilter,
        },
      },
      sort: [{ _score: { order: 'desc' } }, { averageRating: 'desc' }],
      size: 5,
    }),
    client.search<StoreSearchDocument>({
      index: STORE_SEARCH_INDEX,
      query: {
        bool: {
          must: [
            {
              nested: {
                path: 'services',
                query: {
                  multi_match: {
                    query: q,
                    fields: ['services.serviceName^2', 'services.categoryName'],
                    fuzziness: 'AUTO',
                  },
                },
              },
            },
          ],
          filter: cityFilter,
        },
      },
      sort: [
        {
          'services.basePrice': {
            order: 'asc',
            mode: 'min',
            nested: {
              path: 'services',
              filter: {
                multi_match: {
                  query: q,
                  fields: ['services.serviceName', 'services.categoryName'],
                  fuzziness: 'AUTO',
                },
              },
            },
          },
        },
      ],
      size: 25,
    }),
  ]);

  return {
    stores: hitsFrom(storeResponse.hits.hits),
    services: hitsFrom(serviceResponse.hits.hits),
  };
}

function hitsFrom(hits: Array<{ _source?: StoreSearchDocument; _score?: number | null }>): StoreSearchHit[] {
  return hits.flatMap((hit) => hit._source ? [{ document: hit._source, score: hit._score ?? null }] : []);
}

function getSort(input: StoreSearchInput): estypes.Sort {
  switch (input.sort) {
    case 'rating':
      return [{ averageRating: 'desc' }, { totalOrders: 'desc' }];
    case 'price_asc':
      return [{ minPrice: { order: 'asc', missing: '_last' } }];
    case 'price_desc':
      return [{ minPrice: { order: 'desc', missing: '_last' } }];
    case 'distance':
      return [
        {
          _geo_distance: {
            location: { lat: input.lat!, lon: input.lng! },
            order: 'asc',
            unit: 'km',
            ignore_unmapped: true,
            missing: '_last',
          },
        },
      ];
    default:
      return [{ _score: { order: 'desc' } }, { averageRating: 'desc' }, { totalOrders: 'desc' }];
  }
}

function toSearchDocument(seller: {
  id: string;
  storeName: string;
  city: string;
  description: string | null;
  averageRating: unknown;
  totalOrders: number;
  lat: number | null;
  lng: number | null;
  services: Array<{
    serviceId: string;
    serviceName: string;
    categoryId: string;
    categoryName: string;
    basePrice: unknown;
    unit: string;
  }>;
}): StoreSearchDocument {
  const services = seller.services.map((service) => ({
    serviceId: service.serviceId,
    serviceName: service.serviceName,
    categoryId: service.categoryId,
    categoryName: service.categoryName,
    basePrice: Number(service.basePrice),
    unit: service.unit,
  }));
  return {
    sellerId: seller.id,
    storeName: seller.storeName,
    city: seller.city,
    description: seller.description,
    averageRating: Number(seller.averageRating),
    totalOrders: seller.totalOrders,
    minPrice: services.length ? Math.min(...services.map((service) => service.basePrice)) : null,
    ...(seller.lat !== null && seller.lng !== null ? { location: { lat: seller.lat, lon: seller.lng } } : {}),
    services,
  };
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 404;
}
