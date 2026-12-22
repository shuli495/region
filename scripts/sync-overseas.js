const Mysql = require('../dist/config/db/Mysql').default;
const { initialize } = require('../dist/app/service/Runtime');
const version = require('../dist/app/service/VersionService').default;

async function main() {
    const args = process.argv.slice(2);
    const country = args.find((arg) => arg !== '--cached');
    try {
        await initialize();
        await version.overseas.run(
            true,
            country,
            undefined,
            args.includes('--cached'),
        );
        console.log(JSON.stringify(await version.overseas.status(), null, 2));
    } finally {
        if (Mysql.client) await Mysql.client.end();
    }
}
main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
