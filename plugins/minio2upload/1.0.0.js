const { Client } = require('minio');

// ====================== MinIO 连接配置（换环境时改这里）=====================
// 可被运行时变量覆盖：rule-process run -p minio={"endPoint":"1.2.3.4","port":9000,"accessKey":"...","secretKey":"..."}
// -p 的值会 JSON.parse 成对象后整体替换 minio 字段，文件内常量仅作默认值
const MINIO_CONFIG = {
    endPoint: '10.24.20.167',   // MinIO 服务地址
    port: 9000,                  // MinIO 端口
    useSSL: false,               // 是否开启 HTTPS
    accessKey: 'mifcp',          // 访问密钥
    secretKey: 'mifcp@5buyshjHsic', // 安全密钥
    bucket: 'dsh-demo',          // 上传目标桶名称
    prefix: '',               // 对象键前缀，如 'backup/'（自动补尾部斜杠）
    overwrite: true,         // false=已存在的同名对象跳过（断点续跑），true=覆盖重传
    autoCreateBucket: true,  // 桶不存在时是否自动创建
    urlExpiry: 7 * 24 * 60 * 60,        // 预签名在线链接有效期（秒），默认 7 天，SigV4 上限即 7 天
};

// 后缀 → MIME 映射：浏览器靠 Content-Type 决定在线预览还是强制下载
const MIME_MAP = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.svg': 'image/svg+xml', '.webp': 'image/webp',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain', '.html': 'text/html', '.css': 'text/css',
    '.js': 'text/javascript', '.json': 'application/json',
    '.xml': 'application/xml',
    '.mp4': 'video/mp4', '.mp3': 'audio/mpeg',
};

function getContentType(ext) {
    return MIME_MAP[ext.toLowerCase()] || 'application/octet-stream'; // 未识别后缀回退，保持下载行为
}

/**
 * 探测对象是否已存在（statObject 不存在时抛错，按不存在处理；后续上传失败会单独报错兜底）
 */
async function objectExists(client, bucket, objectKey) {
    try {
        //statObject：查询一个对象的元信息（是否存在、大小、最后修改时间、ETag 等），不会下载文件本体
        // 1. bucketName（string，必填）：桶名称，你代码里传的是 `bucket`
        // 2. objectName（string，必填）：对象键（路径 + 文件名），你代码里传的是 `objectKey`
        // 3. statOpts（object，可选）：附加选项，常用 `{ versionId: 'xxx' }` 查指定版本对象；不传就是 `{}`
        // 4. callback（function，可选）：回调；不写回调就返回 Promise，适合 `await`
        await client.statObject(bucket, objectKey);
        return true;
    } catch (e) {
        return false;
    }
}

async function* writingRules(inputArray, outputNodeTemplate, ctx) {
    // 运行时变量覆盖：ctx.vars.minio 为 -p / WEB body.vars 注入的对象
    const cfg = { ...MINIO_CONFIG, ...(ctx.vars.minio || {}) };
    const prefix = cfg.prefix ? (cfg.prefix.endsWith('/') ? cfg.prefix : cfg.prefix + '/') : '';

    if (!cfg.accessKey || !cfg.secretKey || !cfg.bucket) {
        ctx.logError('[minio] 配置缺失 accessKey/secretKey/bucket');
    }

    const client = new Client({
        endPoint: cfg.endPoint,
        port: Number(cfg.port),
        useSSL: !!cfg.useSSL,
        accessKey: cfg.accessKey,
        secretKey: cfg.secretKey,
    });

    // 桶检查：默认缺失即终止（配置写错桶名时避免误建桶）
    const isBucketExists = await client.bucketExists(cfg.bucket);//指定存储桶是否存在,返回true/false
    if (!isBucketExists) {
        if (cfg.autoCreateBucket) {
            await client.makeBucket(cfg.bucket);//创建桶
            ctx.logInfo(`[minio] 桶不存在，已自动创建: ${cfg.bucket}`);
        } else {
            ctx.logError(`[minio] 目标桶不存在: ${cfg.bucket}（可设 autoCreateBucket: true 自动创建）`);
        }
    }

    //获所有文件
    const files = inputArray.filter(node => !node.isDirectory);
    ctx.logInfo(`[minio] 目标 ${cfg.endPoint}:${cfg.port}/${cfg.bucket}${prefix}，待上传文件数: ${files.length}`);

    // 保存每一个文件上传结果
    const results = [];
    // stream 模式：node.content 为 null，fPutObject 直接读 node.path 上传，大文件自动分片，不占内存
    for (const node of files) {
        // 拼接对象完整 key：前缀 + 文件名
        const objectKey = `${prefix}${node.base}`;
        // 判断对象在 MinIO 上是否已经存在
        const isObjectExists = await objectExists(client, cfg.bucket, objectKey);
        try {
            if (!cfg.overwrite && isObjectExists) {
                ctx.logWarn(`[minio] 跳过已存在: ${objectKey}`);
                results.push({ file: node.path, objectKey, size: node.size, status: '跳过(已存在)' });
                continue;
            }
            // fPutObject：直接按本地文件路径上传，大文件自动分片，不把文件加载进内存
            await client.fPutObject(cfg.bucket, objectKey, node.path, { 'Content-Type': getContentType(node.ext) });
            // 用 statObject 取回
            const objStat = await client.statObject(cfg.bucket, objectKey);
            // presignedGetObject：生成带签名的临时在线链接，浏览器点开即可查看/下载，无需 MinIO 账号，有效期 urlExpiry 秒
            const url = await client.presignedGetObject(cfg.bucket, objectKey, cfg.urlExpiry);
            ctx.logInfo(`===========================================================================`);
            ctx.logInfo(`[minio] 上传成功: [本地]${node.base} -> [服务器]${cfg.bucket}/${objectKey} `);
            ctx.logInfo(`文件大小：${node.size} bytes`);
            ctx.logInfo(`etag编号：${objStat.etag}`);
            ctx.logInfo(`在线链接：${url}`);
            results.push({
                file: node.path,
                objectKey,
                size: node.size,
                status: '成功',
                etag: objStat.etag,
                versionId: objStat.versionId,
                url
            });
        } catch (err) {
            ctx.logWarn(`[minio] 上传失败: ${node.base} -> ${err.message}`);
            results.push({ file: node.path, objectKey, size: node.size, status: `失败: ${err.message}` });
        }
    }

    // 汇总报告：走正常输出节点落盘
    const success = results.filter(result => result.status === '成功').length;
    const skipped = results.filter(result => result.status.startsWith('跳过')).length;
    ctx.logInfo(`===========================================================================`);
    ctx.logInfo(`[minio] 全部完成: 成功 ${success} / 跳过 ${skipped} / 失败 ${results.length - success - skipped}`);
    yield [{
        ...outputNodeTemplate,
        fileName: 'result',
        normExt: 'json',
        content: JSON.stringify({
            时间: new Date().toISOString(),
            目标: `${cfg.endPoint}:${cfg.port}/${cfg.bucket}${prefix}`,
            上传: {
                总数: results.length,
                成功: success,
                跳过: skipped,
                失败: results.length - success - skipped,
            },
            明细: results,
        }, null, 2),
    }];
}

module.exports = {
    name: 'minio2upload',
    version: '1.0.0',
    process: writingRules,
    mode: 'stream', // stream 模式：引擎不读 content 进内存，fPutObject 按路径直传
    description: '将输入目录文件上传 MinIO：fPutObject 大文件自动分片、默认跳过已存在对象支持断点续跑、单文件失败不中断，输出 result.json 汇总',
    input: {
        normExt: 'file',
        description: '文件'
    },
    output: {
        normExt: '',
        description: '上传后的id+明细'
    },
    rely: {
        minio: '8.0.0'
    },
};
