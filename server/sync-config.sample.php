<?php
// 复制为 sync-config.php 后填写；不要提交真实 token 到仓库。
return [
    // 必须放在 wwwroot 之外，避免被 HTTP 直接访问
    'data_dir' => __DIR__ . '/../sync-data',
    'token' => 'CHANGE_ME_64_HEX', // openssl rand -hex 32
    'owner' => 'default',
    'quota_bytes' => 1024 * 1024 * 1024, // 1GB（空间共 2GB）
    'max_session_bytes' => 64 * 1024 * 1024,
    'chunk_bytes' => 4 * 1024 * 1024,
];
