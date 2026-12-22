CREATE TABLE IF NOT EXISTS `region` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `parent_id` int unsigned DEFAULT NULL,
  `code` varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `level_type` smallint unsigned NOT NULL,
  `depth` tinyint unsigned NOT NULL,
  `has_children` tinyint unsigned NOT NULL DEFAULT 0,
  `name_cn` varchar(64) DEFAULT NULL,
  `name_en` varchar(128) DEFAULT NULL,
  `name_local` varchar(128) DEFAULT NULL,
  `name_pinyin` varchar(128) DEFAULT NULL,
  `name_jianpin` varchar(64) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_region_code` (`code`),
  KEY `idx_region_parent` (`parent_id`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci ROW_FORMAT=DYNAMIC;

CREATE TABLE IF NOT EXISTS `region_detail` (
  `region_id` int unsigned NOT NULL,
  `region_code` varchar(32) DEFAULT NULL,
  `phone_code` varchar(32) DEFAULT NULL,
  `zone` tinyint unsigned DEFAULT NULL,
  `utc` varchar(6) DEFAULT NULL,
  `lng` double DEFAULT NULL,
  `lat` double DEFAULT NULL,
  `capital` tinyint unsigned NOT NULL DEFAULT 0,
  `osm_id` varchar(64) DEFAULT NULL,
  `geo_names_id` int unsigned DEFAULT NULL,
  PRIMARY KEY (`region_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `region_search` (
  `region_id` int unsigned NOT NULL,
  `parent_id` int unsigned DEFAULT NULL,
  `search_text` text NOT NULL,
  PRIMARY KEY (`region_id`),
  KEY `idx_search_parent` (`parent_id`, `region_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `data_version` (
  `scope` tinyint unsigned NOT NULL,
  `version` int unsigned NOT NULL,
  `checksum` char(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`scope`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS region_sync_schedule (
  id TINYINT UNSIGNED PRIMARY KEY,
  settings JSON NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_logo (
  code varchar(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  logo varchar(2048) NOT NULL,
  updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_change_review (
        id VARCHAR(96) PRIMARY KEY, source VARCHAR(16) NOT NULL, scope TINYINT NOT NULL,
        title VARCHAR(255) NOT NULL, fingerprint CHAR(64) NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'ready', summary JSON NOT NULL,
        release_version INT UNSIGNED NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_review_item (
        review_id VARCHAR(96) NOT NULL, table_name VARCHAR(32) NOT NULL, row_id INT UNSIGNED NOT NULL,
        before_data JSON NULL, after_data JSON NULL,
        PRIMARY KEY(review_id,table_name,row_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_overseas_parent_map (
        country_id INT UNSIGNED NOT NULL, source_key VARCHAR(96) CHARACTER SET ascii NOT NULL,
        target_id INT UNSIGNED NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY(country_id,source_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_overseas_evidence (
    country_id INT UNSIGNED NOT NULL, source_key VARCHAR(96) CHARACTER SET ascii NOT NULL,
    fingerprint CHAR(64) NOT NULL, conclusion VARCHAR(32) NOT NULL, reason VARCHAR(512) NOT NULL,
    url VARCHAR(1024) NOT NULL, checked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(country_id,source_key,fingerprint)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_overseas_keep (
    country_id INT UNSIGNED NOT NULL, source_key VARCHAR(96) CHARACTER SET ascii NOT NULL,
    fingerprint CHAR(64) NOT NULL, decided_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(country_id,source_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_overseas_proposal (
    country_id INT UNSIGNED NOT NULL, source_key VARCHAR(96) CHARACTER SET ascii NOT NULL,
    category VARCHAR(24) NOT NULL, fingerprint CHAR(64) NOT NULL, detail JSON NOT NULL,
    PRIMARY KEY(country_id,source_key), KEY category_idx(country_id,category)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_overseas_batch (
    id TINYINT PRIMARY KEY, owner_id BIGINT UNSIGNED NOT NULL, progress JSON NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_overseas_run (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, country_id INT UNSIGNED NOT NULL,
        status VARCHAR(24) NOT NULL, summary JSON, last_error TEXT, release_version INT UNSIGNED,
        checked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        KEY country_history(country_id,id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_global_version (
  version BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  china_version INT UNSIGNED NOT NULL,
  overseas_version INT UNSIGNED NOT NULL,
  changes JSON NOT NULL,
  release_version INT UNSIGNED NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'applied',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY release_idx(release_version), KEY current_idx(status,version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_sync_identity (
    version INT UNSIGNED NOT NULL, region_id INT UNSIGNED NOT NULL, previous_code VARCHAR(32) NOT NULL,
    previous_name VARCHAR(64) NOT NULL, official_code VARCHAR(12) NULL, official_name VARCHAR(64) NOT NULL,
    PRIMARY KEY(version,region_id), UNIQUE KEY official_node(version,official_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_overseas_archive (
    original_id INT UNSIGNED PRIMARY KEY, country_code CHAR(2) NOT NULL,
    release_version INT UNSIGNED NOT NULL, original JSON NOT NULL, KEY cc(country_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_overseas_exception (
    geo_names_id INT UNSIGNED PRIMARY KEY, country_code CHAR(2) NOT NULL,
    source_data JSON NOT NULL, KEY cc(country_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_edition_state (id TINYINT PRIMARY KEY, version VARCHAR(16) NOT NULL, digest CHAR(64) NOT NULL, mapping JSON NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS region_edition_job (id TINYINT PRIMARY KEY, token CHAR(36), status VARCHAR(20), step VARCHAR(180), progress TINYINT, plan JSON, last_error TEXT, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_edition_conflict (id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, token CHAR(36) NOT NULL, item JSON NOT NULL, risk TINYINT NOT NULL, decision JSON, KEY by_job(token,id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS region_edition_history (id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, previous_version VARCHAR(16), version VARCHAR(16) NOT NULL, before_hash CHAR(64), after_hash CHAR(64), before_state JSON, after_state JSON, totals JSON, status VARCHAR(16), created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS region_edition_chunk (history_id INT UNSIGNED, kind VARCHAR(12), part INT UNSIGNED, payload LONGBLOB NOT NULL, PRIMARY KEY(history_id,kind,part)) ENGINE=InnoDB;
