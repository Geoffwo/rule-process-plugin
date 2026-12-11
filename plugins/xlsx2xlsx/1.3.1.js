/**
 * 简化版：ExcelJS WorkbookReader 流式读取，只输出一个文件
 * 功能：用映射表按【组合键】（config.main_key_headers / config.map_key_headers，多列联合唯一；单列即普通唯一键）
 *       对主文件每行做查找，命中则将映射表取值列（config.map_value_headers，可多列）按序追加到行尾新列
 * 对齐保证（不要错位）：逐行单独查 Map 后按列号追加到该行尾部，行与值一一对应，不做任何跨行移动；
 *                       追加列用 getCell(列号) 定位，短行（ExcelJS 不存储尾部空单元格）自动对齐表头列
 * 样式保留：读取侧 styles:'cache' 把单元格样式（边框/颜色/字体）、行高、行样式挂进行模型，
 *           写出侧整体搬运行模型（useStyles:true 注册进输出 styles.xml），列宽/隐藏/分级经
 *           columns 透传（含两处 ExcelJS 4.4.0 补丁：Column.fromModel 单参调用、首行 commit 前设列宽），原文件只读
 * 公式降级：公式单元格（含共享公式克隆）一律取缓存结果值落盘，输出与 Excel 显示值一致；
 *           原文件只读不丢公式。ExcelJS 流式读取不维护共享公式表，克隆单元格 formula 为空，
 *           直接搬运会被写侧当字符串渲染成 {"formula":"","result":N} JSON 文本
 * 表头偏移（逻辑偏移映射）：表头未必在第 1 行（前缀标题/备注/空行占位）。读取层自动探测表头物理行号
 *   （或 config.header_row 手动指定）；前缀行原样透传到输出保持原行布局，数据行一律从"表头行之后"开始。
 *   探测穷尽（窗口耗尽/手动行号被越过/整个 sheet 行数不足）不抛错：告警一次并降级为该 sheet 整体
 *   原样透传（不追加列、不做映射，样式/列宽照常保留），流程继续。
 * 与 01-合并sheet.js、02-唯一结算号.js 同目录（ruleDir 根）串行执行
 */
const path = require('path');
const fs = require('fs');

// UTF-8 跨 chunk 乱码补丁：ExcelJS 4.4.0 parse-sax 逐 Buffer 调 bufferToString
// 且 TextDecoder.decode 未带 {stream:true}，中文跨 chunk 会变 U+FFFD。
// 须在 require('exceljs') 之前打上（届时 parse-sax 才解构该函数）
const bufferDecode = require('exceljs/lib/utils/browser-buffer-decode');
const textDecoder = new TextDecoder('utf-8');
bufferDecode.bufferToString = c => typeof c === 'string' ? c : textDecoder.decode(c, { stream: true });

// 列宽丢失补丁：ExcelJS 4.4.0 worksheet-reader 解析完 <cols> 后调用 Column.fromModel(cols)（单参），
// 但该静态方法签名是 fromModel(worksheet, cols)——cols 数组被当作 worksheet、第二参恒 undefined，
// 恒返回 null，列宽/隐藏/分级全部丢失。此处包装兼容单参调用（补占位 worksheet；占位仅被
// width/hidden/outlineLevel 等读取用到，getColumnKey 等不会被触发）。双参调用（非流式 worksheet）原样透传。
const Column = require('exceljs/lib/doc/column');
const columnFromModelOrig = Column.fromModel;
Column.fromModel = function (a, b) {
    if (b === undefined) {
        return columnFromModelOrig.call(this, { properties: { outlineLevelCol: 0 } }, a);
    }
    return columnFromModelOrig.call(this, a, b);
};

const ExcelJS = require('exceljs');
const { Types: CellTypes } = require('exceljs/lib/doc/cell'); // 单元格模型类型枚举（引擎外补丁/净化用）

// 配置集中对象
const config = {
    main_file: '31',                    // 主文件名匹配关键字（前缀匹配，容忍时间戳后缀）
    main_key_headers: ['唯一就诊标识','医院项目编码'],           // 主文件组合键列名（多列联合唯一；单列即普通唯一键）
    map_file: '01',           // 映射文件名匹配关键字（前缀匹配）
    map_key_headers: ['就诊流水号','医院项目编码'],             // 映射表组合键列名（与主文件组合键一一对应、同序）
    map_value_headers: ['是否已退回','退回文件来源'],               // 映射表中追加到主文件行尾的取值列（可多列，按序追加）
    // output_file: '05.血氧饱和度监测收费总时长超医嘱执行时间'+'-追加来源'+'.xlsx',      // 输出文件名
    // output_file: '07.血清天门冬氨酸氨基转移酶测定、血清丙氨酸氨基转移酶测定单日支付大于1次1'+'-追加来源'+'.xlsx',      // 输出文件名
    // output_file: '09.通过计算的方式得出间接胆红素收取血清间接胆红素测定干化学法费用-住院'+'-追加来源'+'.xlsx',      // 输出文件名
    // output_file: '10.无医嘱收单穴位埋针治疗费用'+'-追加来源'+'.xlsx',      // 输出文件名
    // output_file: '11.无医嘱收隔物灸法费用'+'-追加来源'+'.xlsx',      // 输出文件名
    // output_file: '26.开展“精神科监护”同时收取“精神病护理”费'+'-追加来源'+'.xlsx',      // 输出文件名
    // output_file: '28.开展“心理治疗(个体、家庭、团体)”时同时收取“心理咨询”费'+'-追加来源'+'.xlsx',      // 输出文件名
    // output_file: '29.鼻饲管置管住院期间大于1'+'-追加来源'+'.xlsx',      // 输出文件名
    // output_file: '30.住院期间收取糖化血红蛋白测定色谱法大于1'+'-追加来源'+'.xlsx',      // 输出文件名
    output_file: '31.收取床位费超实际住院天数'+'-追加来源'+'.xlsx',      // 输出文件名
    header_row: 0,                               // 表头物理行号（1-based）；0=自动探测
    header_scan_rows: 20,                        // 自动探测窗口：前 N 行内找包含全部必需列名的行
    log_every: 10000                             // 进度日志间隔行数
};

// 组合键内部连接符：\u0001（SOH）不会出现在正常单元格文本中，避免键值含分隔符造成碰撞
const KEY_SEP = '\u0001';

/**
 * 构造组合键：按列索引序取值 trim 后用 KEY_SEP 连接
 * @param {any[]} rowVals 当前行值数组
 * @param {number[]} keyIdxList 键列索引数组
 * @returns {{key: string, incomplete: boolean}} incomplete=true 表示任一组成列为空（键不完整）
 */
function buildKey(rowVals, keyIdxList) {
    const parts = keyIdxList.map(idx => String(rowVals[idx] ?? '').trim());
    // 任一组成列为空即视为键不完整（与单键"空键跳过"行为对齐）
    if (parts.some(p => p === '')) return { key: '', incomplete: true };
    return { key: parts.join(KEY_SEP), incomplete: false };
}

async function writingRules(inputArray, outputNodeTemplate, ctx) {
    const mainFile = inputArray.find(file => file.name && file.name.startsWith(config.main_file) && file.normExt === 'xlsx');
    if (!mainFile) throw new Error(`未找到主文件: ${config.main_file}*.xlsx`);

    const mapFile = inputArray.find(file => file.name && file.name.startsWith(config.map_file) && file.normExt === 'xlsx');
    if (!mapFile) throw new Error(`未找到映射文件: ${config.map_file}*.xlsx`);

    console.log(`[主文件] ${mainFile.name}.xlsx，键列【${config.main_key_headers.join('、')}】`);
    console.log(`[映射表] ${mapFile.name}.xlsx，键列【${config.map_key_headers.join('、')}】→ 取值列【${config.map_value_headers.join('、')}】`);

    // 阶段1：全量加载映射表（映射表需先读完才能逐行查找；内存 = Map，与主文件行数无关）
    const mapStats = await loadMapping(mapFile.path);
    console.log(`映射表载入完成: ${mapStats.mapRows} 行，唯一键 ${mapStats.map.size} 个（重复键 ${mapStats.dupKeys} 首次出现优先，空键 ${mapStats.emptyKeys} 跳过）`);

    const outputDir = outputNodeTemplate.path // 临时目录绝对路径
    // 引擎只在写返回的 json 节点时才 createHostDir，规则自写 xlsx 前须确保目录存在，否则 ENOENT
    fs.mkdirSync(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, config.output_file);
    const stats = await streamMapXlsx(mainFile.path, outputPath, mapStats.map);

    console.log(`映射完成: 主文件共 ${stats.totalRows} 行，命中追加 ${stats.matchedRows} 行，未命中留空 ${stats.unmatchedRows} 行（空键 ${stats.emptyKeyRows}，行尾截断补齐 ${stats.paddedRows} 行）`);
    if (stats.noHeaderSheets.length) {
        console.log(`未探测到表头的 sheet（原样透传未做映射）: ${stats.noHeaderSheets.join('、')}`);
    }
    console.log(`输出文件: ${outputPath}`);

    return [{
        ...outputNodeTemplate,
        fileName: 'result-map', // 与 01(result.json)、02(result-unique.json) 区分，避免串行执行时互相覆盖
        normExt: 'json',
        content: JSON.stringify({
            main: `${mainFile.name}.xlsx`,
            map: `${mapFile.name}.xlsx`,
            keyColumns: { main: config.main_key_headers, map: config.map_key_headers },
            valueColumns: config.map_value_headers,
            mapTable: { rows: mapStats.mapRows, uniqueKeys: mapStats.map.size, dupKeys: mapStats.dupKeys, emptyKeys: mapStats.emptyKeys, headerRow: mapStats.headerRow },
            totalRows: stats.totalRows,
            matchedRows: stats.matchedRows,
            unmatchedRows: stats.unmatchedRows,
            emptyKeyRows: stats.emptyKeyRows,
            paddedRows: stats.paddedRows,
            noHeaderSheets: stats.noHeaderSheets,
            sheets: Object.entries(stats.sheetRows).map(([name, s]) => ({ sheet: name, headerRow: (stats.headerRows && stats.headerRows[name]) ?? null, rows: s.rows, matched: s.matched })),
            output: { file: config.output_file, path: outputPath, rows: stats.totalRows }
        }, null, 2)
    }];
}

/**
 * 全量加载映射表（只读第一个 sheet）为 Map：组合键（多列 trim 后 \u0001 连接）→ 值数组
 * 重复键：首次出现优先（保留先到值，计入 dupKeys 统计）；任一键列为空视为键不完整跳过
 * @param {string} mapPath 映射文件路径
 * @returns {Promise<{map:Map, mapRows:number, dupKeys:number, emptyKeys:number, headerRow:number|null}>}
 */
async function loadMapping(mapPath) {
    const map = new Map(); // key → 值数组（与 config.map_value_headers 同序）
    const stats = { map, mapRows: 0, dupKeys: 0, emptyKeys: 0 };
    let sheetIndex = 0;
    let keyIdxList = null;
    let valIdxList = null;

    const readRet = await streamReaderXlsx(mapPath, async (data) => {
        const { sheetName, rowVals, isHeader, isPrefix } = data;
        if (isPrefix) return; // 表头前缀行（标题/备注/空行）不参与映射
        if (isHeader) {
            sheetIndex++;
            if (sheetIndex !== 1) return; // 只用第一个 sheet
            keyIdxList = config.map_key_headers.map(h => {
                const idx = rowVals.indexOf(h);
                if (idx === -1) {
                    throw new Error(`映射表【${sheetName}】缺少键列表头【${h}】`);
                }
                return idx;
            });
            valIdxList = config.map_value_headers.map(h => {
                const idx = rowVals.indexOf(h);
                if (idx === -1) {
                    throw new Error(`映射表【${sheetName}】缺少取值列表头【${h}】`);
                }
                return idx;
            });
            return;
        }
        if (sheetIndex !== 1) return; // 后续 sheet 跳过

        stats.mapRows++;
        const { key, incomplete } = buildKey(rowVals, keyIdxList);
        if (incomplete) {
            stats.emptyKeys++; // 任一组成键列为空，整行视为键不完整
            return;
        }
        if (map.has(key)) {
            stats.dupKeys++;
            return; // 首次出现优先
        }
        // 值保留原始类型（如住院号为数值），字符串才 trim
        map.set(key, valIdxList.map(idx => {
            const v = rowVals[idx];
            return typeof v === 'string' ? v.trim() : v;
        }));
    }, [...config.map_key_headers, ...config.map_value_headers], 'first'); // 只在第 1 个 sheet 探测表头

    // 映射表无表头：降级为空映射（主文件所有行不命中，照常追加空列），不中断流程
    if (readRet.noHeaderSheets && readRet.noHeaderSheets.length) {
        console.log(`[警告] 映射表【${path.basename(mapPath)}】未探测到表头，映射视为空表（主文件所有行不命中留空）`);
        stats.headerRow = null;
        return stats;
    }
    if (stats.mapRows === 0) throw new Error(`映射表【${mapPath}】第一个 sheet 无数据行`);
    stats.headerRow = Object.values(readRet.headerRows)[0] || 1; // 第 1 个 sheet 的表头物理行号
    return stats;
}

/**
 * 流式处理主文件：保持原 sheet 结构，每行行尾按序追加映射取值列，逐行查找保证不错位
 * @param {string} inputPath 主文件路径
 * @param {string} outputPath 输出文件路径
 * @param {Map} map 映射 Map：键 → 值数组
 * @returns {Promise<{totalRows:number, matchedRows:number, unmatchedRows:number, emptyKeyRows:number, sheetRows:object, noHeaderSheets:string[]}>}
 */
async function streamMapXlsx(inputPath, outputPath, map) {
    const stats = { totalRows: 0, matchedRows: 0, unmatchedRows: 0, emptyKeyRows: 0, paddedRows: 0, sheetRows: {}, noHeaderSheets: [] };
    const sheetStats = new Map(); // sheetName -> { rows, matched }
    const columnSetSheets = new Set(); // sheetName -> 已透传列宽（每 sheet 一次性）
    let mainKeyIdxList = null; // 主文件组合键列索引数组（每个 sheet 表头解析后更新）
    let headerLen = 0;   // 本 sheet 表头列数（追加列定位基准）

    // 业务处理钩子：写出同结构 sheet（保留原样式），行尾追加映射值
    const onHandle = async (data, writer) => {
        const { sheetName, rowVals, row, isHeader, isPrefix, columns } = data;
        const sheet = writer.getSheet(sheetName); // 保持原 sheet 名与结构

        // 列宽透传：必须在 sheet 首个事件到达时（首行 commit 之前）设置——WorksheetWriter 在首行
        // commit 时即写出 <cols>，之后再设无效（前缀行先于表头写出会触发此问题）。
        // ExcelJS 流式读取不解析列级样式，仅保留宽度/隐藏/分级。
        if (columns && columns.length && !columnSetSheets.has(sheetName)) {
            columnSetSheets.add(sheetName);
            const colDefs = columns
                .filter(c => c.width !== undefined)
                .map(c => ({ width: c.width, hidden: c.hidden, outlineLevel: c.outlineLevel }));
            if (colDefs.length) sheet.columns = colDefs;
        }

        // 行写出：整体搬运读取侧行模型（值+行高+单元格/行样式），无模型的空行退回纯值写出。
        // 共享公式克隆净化：克隆单元格 <f t="shared" si="N"/>（公式文本在 master 单元格，Excel 只显示
        // 缓存值）被 ExcelJS 读成 {formula:'', result}，formula 空字符串是 falsy，Value.getType 判为
        // JSON 值并 JSON.stringify 成文本（输出单元格变成 {"formula":"","result":12} 字符串）。
        // 此处降级为缓存结果（与 Excel 显示一致）；真公式（formula 非空）走 Formula 类型正常往返，不处理。
        const writeRow = (appendVals) => {
            const wRow = sheet.getRow(row.number); // 沿用原物理行号，输出行布局与原文件一致
            const model = row.model;               // 空行（无值无行高）时为 null
            if (model) {
                for (const c of model.cells || []) {
                    const rv = c && c.rawValue;
                    if (rv && typeof rv === 'object' && 'result' in rv) {
                        c.value = rv.result ?? null;
                        c.type = typeof rv.result === 'number' ? CellTypes.Number : CellTypes.String;
                        delete c.rawValue;
                    }
                }
                wRow.model = model;
            } else {
                wRow.values = rowVals;
            }
            if (appendVals) {
                appendVals.forEach((v, i) => {
                    // 追加列按列号定位：短行（尾部空单元格被读取器截断）自动对齐到表头列下；新列默认样式
                    wRow.getCell(headerLen + 1 + i).value = v;
                });
            }
            if (rowVals.length < headerLen) stats.paddedRows++; // 行尾截断短行统计
            wRow.commit();
        };

        if (isPrefix) {
            // 表头前的前缀行（标题/备注/空行）：原样透传（含样式），保持输出与原文件一致的行布局
            writeRow(null);
            return;
        }

        if (isHeader) {
            mainKeyIdxList = config.main_key_headers.map(h => {
                const idx = rowVals.indexOf(h);
                if (idx === -1) {
                    throw new Error(`【${sheetName}】缺少表头【${h}】`);
                }
                return idx;
            });
            // 防止追加列与原表头重名造成列语义混乱
            for (const h of config.map_value_headers) {
                if (rowVals.includes(h)) {
                    throw new Error(`【${sheetName}】已存在同名列【${h}】，追加列将造成列重复`);
                }
            }
            headerLen = rowVals.length; // 记录表头列数，供追加列定位
            sheetStats.set(sheetName, { rows: 0, matched: 0 });
            writeRow(config.map_value_headers); // 表头行尾追加取值列名
            return;
        }

        const s = sheetStats.get(sheetName);
        stats.totalRows++;
        s.rows++;

        // 逐行查映射：键不完整（任一组成列为空）→ 全部留空；未命中 → 全部留空；命中 → 按序追加映射值
        const { key, incomplete } = buildKey(rowVals, mainKeyIdxList);
        if (incomplete) {
            stats.emptyKeyRows++;
            writeRow(config.map_value_headers.map(() => ''));
        } else {
            const hit = map.get(key);
            if (hit === undefined) {
                stats.unmatchedRows++;
                writeRow(config.map_value_headers.map(() => ''));
            } else {
                stats.matchedRows++;
                s.matched++;
                writeRow(hit);
            }
        }
    };

    const writer = streamWriterXlsx(outputPath);
    // for await 迭代天然背压：上一行未写完，下一行不解析，无需手工串行队列
    const readRet = await streamReaderXlsx(inputPath, async (data) => {
        await onHandle(data, writer);
    }, config.main_key_headers); // 主文件每个 sheet 都探测表头（必需列=主键列）
    await writer.commit();

    stats.headerRows = readRet.headerRows; // sheetName → 表头物理行号
    stats.noHeaderSheets = readRet.noHeaderSheets || []; // 无表头降级透传的 sheet
    // 无表头 sheet 没有 isHeader 事件，不会建 sheetStats 条目，这里补齐以便 result 汇总
    stats.noHeaderSheets.forEach(n => {
        if (!sheetStats.has(n)) sheetStats.set(n, { rows: 0, matched: 0 });
    });
    stats.sheetRows = Object.fromEntries(sheetStats);
    return stats;
}


/**
 * 打印进度日志
 * @param {object} totalRows
 * @param {number} startTime 开始时间戳 Date.now()
 * @param {number} logEvery 间隔行数
 */
function log(totalRows, startTime, logEvery) {
    if (logEvery <= 0) return;
    if (totalRows % logEvery !== 0) return;

    const elapsedSec = Math.round((Date.now() - startTime) / 1000);
    const speed = elapsedSec > 0 ? Math.round(totalRows / elapsedSec) : 0;
    console.log(`进度: ${totalRows}行 | ${speed}行/s`);
}

/**
 * 判定候选行是否表头：必需列名全部以单元格全等形式出现在本行
 * （标题行文字不会整格等于列名，如"就诊编号统计表"≠"就诊编号"，天然杜绝标题行误判）
 * @param {any[]} rowVals 候选行值数组
 * @param {string[]} expectedHeaders 必需表头列名
 * @returns {boolean}
 */
function isHeaderRow(rowVals, expectedHeaders) {
    return expectedHeaders.every(h => rowVals.includes(h));
}

/**
 * 流式读取器：只负责读，通过回调吐出数据，不写文件
 * 表头逻辑偏移映射（保留格式）：表头未必在第 1 行——
 *   config.header_row > 0：手动指定表头物理行号（1-based），其前的行作为前缀行透传
 *   config.header_row = 0：自动探测，前 config.header_scan_rows 行内首个包含全部必需列名的行视为表头
 *   前缀行（标题/备注/空行）以 isPrefix:true 吐出，由调用方决定透传或忽略；原文件全程只读
 * detectScope='all'：每个 sheet 都探测；'first'：仅第 1 个 sheet 探测
 *   （其余 sheet 维持"首行即表头"旧行为，供只读首 sheet 的调用方整体忽略）
 * 使用 async iterator（for await）：每次迭代真正 await，
 * 写入慢时自动暂停解析（背压），替代事件回调（事件回调返回的 promise 会被丢弃，无背压保证）
 * 普通数据行附带 rowObj = {表头字段:值}
 * @param {string} path
 * @param {Function} onRead 回调：async (data) => {}
 * data: { sheetName:string, rowVals:any[], row:object, isHeader:boolean, isPrefix:boolean, columns:any[] }
 *        row：读取侧行模型（值+行高+单元格/行样式），columns：每个事件都携带（列宽/隐藏/分级，
 *        需在 sheet 首个事件时消费——写侧首行 commit 即写出 <cols>）
 * @param {string[]} expectedHeaders 表头探测必需列名
 * @param {'all'|'first'} detectScope 探测范围
 * @returns {Promise<{totalRows:number, headerRows:object, noHeaderSheets:string[]}>}
 *          headerRows: sheetName → 表头物理行号；noHeaderSheets: 探测穷尽降级的 sheet 名列表
 */
async function streamReaderXlsx(path, onRead, expectedHeaders, detectScope = 'all') {
    // 流式读取器
    const WorkbookReader = ExcelJS.stream.xlsx.WorkbookReader

    const startTime = Date.now();  // 记录开始时间，用于计算速度

    // 初始化流式读取器（选项名必须是 sharedStrings/styles/hyperlinks——旧拼写 readXxx 无效会被忽略）
    const reader = new WorkbookReader(path, {
        sharedStrings: 'cache',  // 缓存共享字符串（标准xlsx内部格式）
        styles: 'cache',         // 缓存样式表：单元格样式（边框/颜色/字体）随行模型携带，供写侧还原
        hyperlinks: 'ignore'     // 忽略超链接，提速
    });

    let totalRows = 0;
    let sheetIdx = 0;
    const headerRows = {};    // sheetName → 表头物理行号
    const noHeaderSheets = []; // 探测穷尽降级的 sheet（无表头，整体透传不做映射）

    // 逐个 sheet 迭代（每次 await，天然背压）
    for await (const worksheetReader of reader) {
        sheetIdx++;
        const sheetName = worksheetReader.name;
        const detect = detectScope === 'all' || sheetIdx === 1;
        let header = null;
        let noHeader = false;      // 探测穷尽降级：该 sheet 无表头，所有行按前缀透传
        let scanned = 0;          // 自动探测已扫描的候选行数
        const pendingPrefix = []; // 表头确定前的缓冲行（必须缓冲：未命中前无法判定是前缀还是数据）

        // 表头命中：先统一吐出缓冲的前缀行，再吐表头行
        const emitHeader = async (row, rowVals) => {
            for (const p of pendingPrefix) {
                await onRead({ sheetName, rowVals: p.rowVals, row: p.row, rowObj: null, isHeader: false, isPrefix: true, columns: worksheetReader.columns });
            }
            pendingPrefix.length = 0;
            header = rowVals;
            headerRows[sheetName] = row.number;
            // columns：该 sheet 的列宽/隐藏/分级信息（cols 元素先于行数据解析完成）
            await onRead({ sheetName, rowVals, row, rowObj: null, isHeader: true, isPrefix: false, columns: worksheetReader.columns });
        };

        // 探测穷尽降级：告警一次，缓冲行与后续行全部按前缀透传（不追加列、不做映射）
        const emitPrefix = async (row, rowVals) => {
            await onRead({ sheetName, rowVals, row, rowObj: null, isHeader: false, isPrefix: true, columns: worksheetReader.columns });
        };
        const degradeNoHeader = async (currentRow, currentVals, reason) => {
            noHeader = true;
            const preview = pendingPrefix.slice(0, 3).map(p => p.rowVals.filter(v => v !== '').join('|')).join(' / ');
            console.log(`[警告] 【${sheetName}】${reason}，未探测到包含列【${expectedHeaders.join('、')}】的表头行（预览: ${preview || '全空'}），该 sheet 原样透传不做映射；如需映射请在 config.header_row 手动指定表头物理行号`);
            for (const p of pendingPrefix) {
                await emitPrefix(p.row, p.rowVals);
            }
            pendingPrefix.length = 0;
            if (currentRow) {
                await emitPrefix(currentRow, currentVals);
            }
        };

        // sheet 内逐行迭代（每次 await，天然背压）
        for await (const row of worksheetReader) {
            // row.values[0] 永远是null，是ExcelJS内部占位，slice切掉
            // row.values = [null, "内科", null, "已审核"]
            // slice(1) → ["内科", null, "已审核"]
            // 公式单元格值是 {formula, result} 对象（流式读取不解析共享公式表），降级取缓存结果
            // （与 Excel 显示一致），避免键拼接出 "[object Object]"、写出 JSON 字符串
            const rowVals = row.values.slice(1).map(v => {
                if (v && typeof v === 'object' && 'result' in v) return v.result ?? '';
                return v ?? '';
            });

            if (!header) {
                // 非探测 sheet：维持旧行为，首行即表头
                if (!detect) {
                    await emitHeader(row, rowVals);
                    continue;
                }
                // 已降级：所有行按前缀透传
                if (noHeader) {
                    await emitPrefix(row, rowVals);
                    continue;
                }
                const manual = config.header_row > 0 && row.number === config.header_row;
                const auto = config.header_row === 0
                    && scanned < config.header_scan_rows
                    && isHeaderRow(rowVals, expectedHeaders);
                if (manual || auto) {
                    await emitHeader(row, rowVals);
                    continue;
                }
                // 探测穷尽：手动指定行号被越过 / 自动窗口耗尽 → 降级透传（不抛错）
                const exhausted = config.header_row > 0
                    ? row.number > config.header_row
                    : scanned + 1 >= config.header_scan_rows;
                if (exhausted) {
                    await degradeNoHeader(row, rowVals, config.header_row > 0
                        ? `手动指定的表头行 ${config.header_row} 未命中`
                        : `前 ${config.header_scan_rows} 行`);
                    continue;
                }
                scanned++;
                pendingPrefix.push({ rowVals, row });
                continue;
            }

            // 组装对象：key=表头，value=当前单元格
            const rowObj = {};
            for (let i = 0; i < header.length; i++) {
                const fieldName = header[i];
                // 防止空表头覆盖、重复表头覆盖
                if (fieldName) {
                    rowObj[fieldName] = rowVals[i];
                }
            }

            totalRows++;
            await onRead({ sheetName, rowVals, row, rowObj, isHeader: false, isPrefix: false, columns: worksheetReader.columns });

            log(totalRows, startTime, config.log_every);
        }

        // 探测模式下整个 sheet 无表头（行数不足扫描窗口或列名缺失）→ 降级透传（不抛错）；
        // 已在行内降级过（noHeader）则跳过，避免重复告警
        if (detect && !header && !noHeader) {
            await degradeNoHeader(null, null, '整个 sheet 行数不足或列名缺失');
        }
        if (noHeader) {
            noHeaderSheets.push(sheetName);
        }
    }

    return { totalRows, headerRows, noHeaderSheets };
}

function streamWriterXlsx(path) {
    // 流式写入器
    const WorkbookWriter = ExcelJS.stream.xlsx.WorkbookWriter

    // 创建流式写出实例，不缓存到内存
    const writer = new WorkbookWriter({
        filename: path,            // 输出文件路径
        useStyles: true,           // 保留单元格样式：行模型携带的样式注册进输出 styles.xml（边框/颜色/字体/行高）
        useSharedStrings: false    // 关闭共享字符串表，简化写入逻辑
    });

    const sheetMap = new Map();

    return {
        /** 用到的时候再创建sheet，加入 map 缓存 */
        getSheet(sheetName) {
            if (!sheetMap.has(sheetName)) {
                // 不存在才新建，懒加载
                const sheet = writer.addWorksheet(sheetName);
                sheetMap.set(sheetName, sheet);
            }
            return sheetMap.get(sheetName);
        },
        /** 最终提交写入（必须调用） */
        async commit() {
            // 完成写入、关闭文件
            await writer.commit();
        }
    };
}

module.exports = {
    config, // 供测试等外部调用读取当前任务配置（引擎不使用此字段）
    name: 'xlsx2xlsx',
    version: '1.3.1',
    process: writingRules,
    mode: 'stream', // 主文件流式读写，映射表全量载入 Map，禁止引擎全量读入主文件
    description: '应用-流式-主文件与追加表映射匹配列+追加列（表头偏移探测 + 原始单元格样式/行高/列宽保留）',
    //disable: true,
    input: {
        normExt: 'xlsx文件 ×2',
        format: '00-疑点明细*.xlsx（主文件）+ 01-结算号与住院号映射*.xlsx（映射表）'
    },
    output: {
        normExt: 'xlsx + json摘要',
        format: '疑点明细-映射住院号.xlsx（原结构 + 行尾追加住院号列）'
    },
    rely: {
        'exceljs': '4.4.0'
    }
};
