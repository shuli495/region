import type { NextConfig } from 'next';
const config: NextConfig = {
    output: process.env.REGION_STANDALONE === 'true' ? 'standalone' : undefined,
    outputFileTracingExcludes: {
        '/*': ['./tmp/**/*', './.venv/**/*', './.env*'],
    },
    outputFileTracingIncludes: {
        '/version/**': [
            './data/full/**/*',
            './data/patches/*.jsonl.gz',
            './data/schema/region.sql',
            './config/overseas/*.json',
            './scripts/overseas*.py',
        ],
    },
    async headers() {
        return [
            {
                source: '/:path*',
                headers: [
                    { key: 'X-Content-Type-Options', value: 'nosniff' },
                    { key: 'X-Frame-Options', value: 'DENY' },
                    { key: 'Referrer-Policy', value: 'same-origin' },
                ],
            },
        ];
    },
};
export default config;
