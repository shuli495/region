type VersionRow = Record<string, any>;

// The current node shows its complete snapshot; older nodes show their changes.
export function releaseVersionRows(
    global: VersionRow,
    current: boolean,
): VersionRow[] {
    if (!current) return global.changes;
    const snapshot = global.effective_versions;
    return [
        { scope: 2, version: Number(snapshot?.china ?? global.china_version) },
        {
            scope: 3,
            version: Number(snapshot?.overseas ?? global.overseas_version),
        },
    ].flatMap(({ scope, version }) => {
        const change = global.changes.find(
            (row: VersionRow) =>
                Number(row.scope) === scope && Number(row.version) === version,
        );
        if (change) return [change];
        const linked = global.linked_versions?.find(
            (row: VersionRow) =>
                Number(row.scope) === scope && Number(row.version) === version,
        );
        if (linked) return [linked];
        return version > 0
            ? [
                  {
                      scope,
                      version,
                      title: '',
                      action: 'carried',
                      release_version: null,
                  },
              ]
            : [];
    });
}

// A subversion is displayed only under its newest visible association.
export function releaseTimelineRows(
    globals: VersionRow[],
    currentVersion: number,
): VersionRow[] {
    const seen = new Set<string>();
    const details = new Map<string, VersionRow>();
    for (const global of globals)
        for (const change of global.changes) {
            const key = `${Number(change.scope)}:${Number(change.version)}`;
            if (
                !details.has(key) &&
                Number(change.release_version) === Number(change.version)
            )
                details.set(key, change);
        }
    return globals.flatMap((global) => {
        const versions = releaseVersionRows(
            global,
            Number(global.version) === currentVersion,
        )
            .map((row) => {
                if (row.action !== 'carried') return row;
                const source = details.get(
                    `${Number(row.scope)}:${Number(row.version)}`,
                );
                return {
                    ...row,
                    release: row.release || source?.release,
                    release_version:
                        row.release_version || source?.release_version || null,
                };
            })
            .filter((row) => {
                if (!Number(row.version)) return true;
                const key = `${Number(row.scope)}:${Number(row.version)}`;
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
        return versions.length ? [{ ...global, versions }] : [];
    });
}
