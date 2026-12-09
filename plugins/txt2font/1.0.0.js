/**
 * handwriting-imitate：txt → 仿手写图片规则（手写风格字体 + 逐字随机扰动）
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 【这是什么】
 * 输入 = txt 文本（批量，非 stream 模式，content 直接可用）。
 * 每个 txt 渲染为一张 PNG「仿手写」图片：字体默认龙藏（业余钢笔手写风），
 * 并对每个字叠加随机扰动（位置抖动 / 旋转 / 斜切 / 缩放 / 字大小不一 / 基线浮动 /
 * 间距忽大忽小 / 墨色深浅），整行再叠加微倾斜——模拟"没练过字的普通人"书写。
 *
 * 【为什么不用 AI 生成式模型】仿手写要求逐字正确，生成式模型不保证不丢字错字，
 * 故走"字形渲染 + 扰动"路线：正确性 100%、离线、包体小（字体 ~19MB）。
 *
 * 【字体来源】首次运行自动下载龙藏体（Google Fonts OFL）到 examples/model/fonts/（axios）；
 *   已存在且体积合格则跳过。换字体 = 改 configUtils.font.downloadUrl 并删本地缓存，
 *   或直接把任意 .ttf 放进 fonts 目录。
 *
 * 【输出（每个 txt 1 个文件，渲染完立即 yield 落盘）】
 *   <txt名>_handwritten.png —— 整页仿手写图片：按 txt 行排版，自动换行（按字宽累计），
 *                               空行 = 段落间距；纸色底 + 深墨字，逐字扰动参数由
 *                               种子确定性生成（同一输入多次运行结果一致，可复现）
 *
 * 【使用方式】
 *   rule-process run -r examples/ruleDir/1.0.2.js -i examples/inputDir -o examples/outputDir
 * ─────────────────────────────────────────────────────────────────────────────
 */

const fs = require('fs');
const path = require('path');
const opentype = require('opentype.js'); // 字体解析：TTF → 字形路径（glyph path）
const sharp = require('sharp');          // SVG → PNG 落盘

// =======================
// 配置区（参照 1.0.1 的 configUtils 范式，按流水线阶段分组）
// =======================
const configUtils = {
    // ── 字体获取：字体名、下载源、合格体积 ──
    font: {
        dir: path.join(process.cwd(), './examples/model/fonts'), // 本地字体目录（自动创建）
        // 字体：龙藏（Google Fonts OFL，业余钢笔手写风——刻意"不像练过字的人写的"）
        fileName: 'LongCang-Regular.ttf',
        // 下载源（Google Fonts 官方 CDN 直链，比 github 仓库稳定）
        downloadUrl: 'https://fonts.gstatic.com/s/longcang/v21/LYjAdGP8kkgoTec8zkRgrXAtXN8.ttf',
        minFontBytes: 1024 * 1024 // 字体最小合格体积：小于此值视为半截下载，需重新拉取
    },

    // ── 页面排版：整页画布几何 + 文字排布 ──
    page: {
        width: 1240,        // 画布宽（A4 @150dpi），文字区域 = width - margin*2
        margin: 100,        // 四周边距（像素）
        fontSize: 44,       // 字号（像素，同时决定行高基准）
        lineHeight: 1.9,    // 行高倍数（相对 fontSize；手写行距偏松更自然）
        paragraphGap: 0.6,  // 空行段落间距：额外加 0.6 倍行高
        letterSpacing: 0.08,// 字间距倍数（相对 fontSize，手写不齐整所以略留缝）
        paperColor: '#fdfcf7', // 纸张底色（微黄白，纯白显得印刷）
        inkColor: '#2f2b28'    // 墨色（近黑偏暖，逐字还会加深浅扰动）
    },

    // ── 逐字扰动：仿真度的核心（幅度均为最大绝对值） ──
    // 业余感 = "没练过字的人"特征：字大小不一、歪斜方向随机、行不直、间距忽大忽小
    jitter: {
        posMax: 3,         // 位置抖动：每字 x/y 各 ±3px
        rotateMax: 4,      // 旋转抖动：每字 ±4°（业余手写常见东倒西歪）
        scalePct: 0.08,     // 缩放抖动：每字 ±8%
        sizeSpread: 0.18,  // 字大小不一：每字额外 0~18% 缩小（有的字写得小、写得急）
        skewMax: 6,        // 斜切抖动：每字 skewX ±6°（横画倾斜 = 业余感主力参数）
        baselineMax: 5,    // 基线浮动：每字额外 y 向 ±5px（手写行不是直线）
        spacingJitter: 3,  // 间距忽大忽小：每字推进量额外 ±3px（时紧时松）
        lineTiltMax: 0.8,  // 整行倾斜：每行独立 ±0.8°（一行写完整行微歪）
        opacityMin: 0.8,   // 墨色深浅下限：每字透明度 0.8~1.0（浓淡不匀）
        seed: 20261209     // 随机种子：固定则同一输入多次运行结果一致（可复现）
    },

    get fontPath() {
        // 惰性解析：字体完整路径（本地存在与否由 ensureFont 负责判断/下载）
        return path.join(this.font.dir, this.font.fileName);
    }
};

// =======================
// 工具函数：mulberry32 种子随机（确定性，同输入同输出）
// =======================
function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296; // 返回 [0,1)
    };
}

// =======================
// 工具函数：扰动值便捷取法 —— rng() ∈ [0,1) 映射到 [-max, +max]
// =======================
function jitterRange(rng, max) {
    return (rng() * 2 - 1) * max;
}

// =======================
// 字体准备：本地存在合格 TTF 则复用，缺失时 axios 下载落盘（失败直接抛出）
// @returns {Buffer} 字体文件字节
// =======================
async function ensureFont() {
    const fontPath = configUtils.fontPath;
    // 已存在且体积合格：直接读取
    if (fs.existsSync(fontPath) && fs.statSync(fontPath).size >= configUtils.font.minFontBytes) {
        console.log(`[字体] 复用本地字体: ${fontPath}`);
        return fs.promises.readFile(fontPath);
    }

    // 缺失或半截：创建目录并下载
    fs.mkdirSync(path.dirname(fontPath), {recursive: true});
    const axios = require('axios'); // 惰性加载：正常复用本地字体时无需 axios
    const url = configUtils.font.downloadUrl;
    console.log(`[字体] 本地缺失，下载 ${url}`);
    const resp = await axios.get(url, {responseType: 'arraybuffer', timeout: 120000});
    const buf = Buffer.from(resp.data);
    if (buf.length < configUtils.font.minFontBytes) {
        throw new Error(`字体下载不完整（${buf.length} bytes < ${configUtils.font.minFontBytes}）：${url}`);
    }
    fs.writeFileSync(fontPath, buf);
    console.log(`[字体] 下载完成: ${fontPath} (${buf.length} bytes)`);
    return buf;
}

// =======================
// 渲染：一行文字 → 一组带扰动的 SVG <g> 片段
// 每个字独立扰动（平移/旋转/斜切/缩放/字大小不一/间距/透明度），字形路径取自 opentype.js（getPath(0,0,fontSize)）
// @param {Font} font 已解析字体对象
// @param {string} line 行文本
// @param {number} startX 行起始 x
// @param {number} baseline 行基线 y
// @param {function} rng 种子随机函数
// @param {number} maxRight 换行右边界（x 超过则返回剩余未排字符）
// @returns {object} {svg, nextX}：SVG 片段 + 本行结束后下一个字的 x 坐标
// =======================
function renderLine(font, line, startX, baseline, rng, maxRight) {
    const {fontSize, letterSpacing, inkColor} = configUtils.page;
    const {posMax, rotateMax, scalePct, sizeSpread, skewMax, baselineMax, spacingJitter, opacityMin} = configUtils.jitter;
    const unitScale = fontSize / font.unitsPerEm; // 字体内部单位 → 像素
    const extraSpacing = letterSpacing * fontSize;

    let parts = [];
    let x = startX;
    for (const ch of line) {
        const glyph = font.charToGlyph(ch);
        // advanceWidth：该字宽度（字体内部单位），乘 unitScale 得像素
        const adv = glyph.advanceWidth * unitScale;

        // 超出右边界：停止本行，交还剩余起点
        if (x + adv > maxRight) break;

        // 缺字（字体未收录，glyph index 0）：留空占位，只推进 x
        if (glyph.index !== 0) {
            // 逐字扰动六件套：位置 / 基线 / 旋转 / 斜切 / 缩放+大小不一 / 墨色浓淡
            const dx = jitterRange(rng, posMax);
            const dy = jitterRange(rng, baselineMax);
            const rot = jitterRange(rng, rotateMax);
            const skew = jitterRange(rng, skewMax);              // 横画倾斜：业余感主力
            const scl = (1 + jitterRange(rng, scalePct)) * (1 - rng() * sizeSpread); // 整体缩放 × 随机写小
            const opacity = opacityMin + rng() * (1 - opacityMin);
            // 字形路径：toSVG() 返回完整 <path d="..."/> 元素（不是裸 d 属性），
            // 以 (0,0) 为字左下基线锚点；fill/opacity 挂在外层 <g> 上由 path 继承
            const glyphSvg = glyph.getPath(0, 0, fontSize).toSVG(2);
            parts.push(
                `<g transform="translate(${(x + dx).toFixed(1)} ${(baseline + dy).toFixed(1)}) rotate(${rot.toFixed(2)}) skewX(${skew.toFixed(2)}) scale(${scl.toFixed(3)})" fill="${inkColor}" opacity="${opacity.toFixed(2)}">${glyphSvg}</g>`
            );
        }
        // 间距忽大忽小：推进量叠加随机（没练过字的人字距不均匀）
        x += adv + extraSpacing + jitterRange(rng, spacingJitter);
    }
    return {svg: parts.join(''), nextX: x};
}

// =======================
// 渲染：整页文本 → 完整 SVG 字符串
// 排版规则：txt 每行从行首排起（超宽自动折行），空行 = 段落间距；
// 每行行首 x 附带 ±1.5 行首浮动（手写每行起笔不齐）
// @param {Font} font 已解析字体
// @param {string[]} lines txt 按行拆分（保留空行）
// @returns {string} 完整 SVG
// =======================
function renderPage(font, lines) {
    const {width, margin, fontSize, lineHeight, paragraphGap, paperColor} = configUtils.page;
    const maxRight = width - margin;                 // 文字区域右边界
    const step = Math.round(fontSize * lineHeight); // 每行基线间距
    const rng = mulberry32(configUtils.jitter.seed); // 全页共用一个随机流：扰动顺序确定

    // 两遍排版：第一遍累计行数（含折行）算画布高度，第二遍产出 SVG
    const linesToLay = [];
    for (const line of lines) {
        if (line === '') { linesToLay.push(''); continue; } // 空行占位（段落间距）
        let remain = line.trimEnd();
        while (remain.length > 0) {
            // 测量本行能排多少字：直接借用 renderLine 的推进逻辑
            const probe = renderLineMeasure(font, remain, margin, maxRight);
            linesToLay.push(probe.laid);
            remain = remain.slice(probe.count);
        }
    }

    // 画布高度：行数 × 行高 + 空行段落额外间距 + 上下边距
    const emptyCount = linesToLay.filter(l => l === '').length;
    const textHeight = linesToLay.length * step + Math.round(emptyCount * paragraphGap * step);
    const height = Math.max(textHeight + margin * 2, 400);

    // 第二遍：逐行产出 SVG 片段
    const body = [];
    let y = margin + fontSize; // 首行基线：margin + 字高（基线在字底部）
    for (const line of linesToLay) {
        if (line === '') {
            y += Math.round(step * paragraphGap); // 空行：只下移段落间距
            continue;
        }
        // 行首起笔浮动：每行 x 起点 ±1.5px，避免左边一刀齐
        const startX = margin + jitterRange(rng, 1.5);
        // 整行倾斜：每行独立 ±lineTiltMax°，围绕行首锚点微歪（一行写完整行走偏）
        const tilt = jitterRange(rng, configUtils.jitter.lineTiltMax);
        const {svg} = renderLine(font, line, startX, y, rng, maxRight);
        body.push(`<g transform="rotate(${tilt.toFixed(2)} ${startX.toFixed(1)} ${y})">${svg}</g>`);
        y += step;
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
           `<rect width="100%" height="100%" fill="${paperColor}"/>${body.join('')}</svg>`;
}

// =======================
// 工具函数：测量一行能排下多少字（与 renderLine 完全同一推进逻辑，纯计算不产 SVG）
// @returns {object} {laid: 实际排下的文本, count: 排下的字符数}
// =======================
function renderLineMeasure(font, line, startX, maxRight) {
    const {fontSize, letterSpacing} = configUtils.page;
    const {spacingJitter, posMax} = configUtils.jitter;
    const unitScale = fontSize / font.unitsPerEm;
    // 安全边距：渲染时每字推进量带 ±spacingJitter 抖动 + 位置 ±posMax，
    // 测量按最坏情况收紧右边界，保证渲染时折行点不比测量晚（不丢字）
    const safeRight = maxRight - (spacingJitter * 2 + posMax + 2);
    let x = startX;
    let count = 0;
    for (const ch of line) {
        const glyph = font.charToGlyph(ch);
        const adv = glyph.advanceWidth * unitScale;
        if (x + adv > safeRight) break;
        x += adv + letterSpacing * fontSize;
        count++;
    }
    return {laid: line.slice(0, count), count};
}

// =======================
// 核心流程：txt → 仿手写 PNG（每个 txt 处理完立即 yield）
// =======================
async function* writingRules(inputArray, outputNodeTemplate) {
    // 前置校验：缺 txt 时 yield 错误说明（不抛出，风格与 1.0.1 一致）
    const txtFiles = inputArray.filter(item => item.normExt === 'txt');
    if (txtFiles.length === 0) {
        yield [{...outputNodeTemplate, content: '错误: 未找到 txt 文本文件（输入目录需包含待仿写的 txt）'}];
        return;
    }

    // 1. 准备字体：本地复用或下载，解析为 opentype Font 对象
    let font;
    try {
        const fontBuf = await ensureFont();
        font = opentype.parse(fontBuf.buffer.slice(fontBuf.byteOffset, fontBuf.byteOffset + fontBuf.byteLength));
    } catch (e) {
        yield [{...outputNodeTemplate, content: `错误: 字体准备失败: ${e.message}\n（可手动下载 TTF 放入 ${configUtils.font.dir}）`}];
        return;
    }

    // 2. 逐个 txt 渲染整页 SVG → sharp 转 PNG → yield 落盘
    for (const txt of txtFiles) {
        const started = Date.now();
        try {
            // content 为字符串（全量模式）或 Buffer，统一转字符串按行拆分
            const text = typeof txt.content === 'string' ? txt.content : txt.content.toString('utf8');
            const lines = text.split(/\r?\n/).map(l => l.replace(/\t/g, '    ')); // 制表符展开为空格

            const svg = renderPage(font, lines);
            const pngBuf = await sharp(Buffer.from(svg)).png().toBuffer();

            yield [{
                ...outputNodeTemplate,
                fileName: `${txt.name}_handwritten`,
                normExt: 'png',
                content: pngBuf
            }];
            console.log(`[handwriting] ${txt.base} 完成: ${lines.length} 行源文本 → PNG ${pngBuf.length} bytes, 耗时 ${Date.now() - started}ms`);
        } catch (e) {
            // 单文件失败：yield 失败说明，不中断其余 txt（风格与 1.0.1 一致）
            yield [{
                ...outputNodeTemplate,
                fileName: `${txt.name}_handwritten`,
                normExt: 'txt',
                content: `错误: ${txt.base} 渲染失败: ${e.message}`
            }];
            console.error(`[handwriting] ${txt.base} 失败: ${e.message}`);
        }
    }
}

module.exports = {
    name: 'txt2font',
    version: '1.0.0',
    process: writingRules,
    description: 'txt → 仿手写图片规则：龙藏体（业余钢笔手写风）+ 逐字随机扰动（位置/旋转/斜切/缩放/字大小不一/基线/间距/墨色）+ 整行微倾斜，模拟没练过字的普通人书写；字体首次运行自动下载，同输入可复现（固定种子），每个 txt 产出一页 PNG',
    notes: [
        '输入：txt 文本（批量，非 stream 模式）',
        '输出：每个 txt 一张 <名>_handwritten.png（整页排版，自动折行，空行=段落间距）',
        '字体默认龙藏 Regular（Google Fonts OFL）；换字体改 configUtils.font.fileName/downloadUrl，或直接把 TTF 放进 examples/model/fonts',
        '业余感参数集中在 configUtils.jitter（skewMax 斜切 / sizeSpread 字大小不一 / spacingJitter 间距 / lineTiltMax 整行倾斜）；固定 seed 保证同一输入多次运行结果一致',
        '运行示例：rule-process run -r examples/ruleDir/1.0.2.js -i examples/inputDir -o examples/outputDir'
    ],
    error: 'txt → 仿手写 PNG 渲染失败（见输出目录内的错误说明文件）',
    input: 'txt 文本文件',
    output: 'PNG 图片（每个 txt 一张）',
    rely: {
        'opentype.js': '2.0.0',
        'sharp': '0.34.5',
        'axios': '0.27.2'
    }
};
