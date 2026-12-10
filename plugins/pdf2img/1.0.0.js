/**
 * pdf2img 规则：PDF 逐页转 PNG 图片
 *
 * 本插件符合 rule-process-plugin 框架约定：
 *   - 导出 module.exports = { name, version, process: writingRules, description, notes, input, output, rely }
 *   - writingRules(inputArray, outputNodeTemplate, ctx) 过滤输入 PDF，逐页渲染 PNG，
 *     每份 PDF yield 一批输出节点（{原文件名}_page{页码}.png）
 *
 * 渲染实现：pdfjs-dist（解析 PDF）+ @napi-rs/canvas（离屏画布）
 *   - pdfjs-dist 的 legacy 构建是 ESM（.mjs），低版本 Node 的 require 不支持，故用动态 import（模块缓存只加载一次）
 *   - standardFontDataUrl：标准字体（Helvetica 等未内嵌字体的 PDF）必需，指向包内 standard_fonts/ 目录
 *   - 默认 scale=2（≈192DPI）渲染，兼顾清晰度与内存；输出图片可直接作为 img2docx 规则的输入链式使用
 */
const path = require('path');
const { createCanvas } = require('@napi-rs/canvas');

// pdfjs-dist 延迟加载（动态 import 的 Promise 缓存，避免每个 PDF 重复加载）
let pdfjsPromise = null;
function loadPdfjs() {
    if (!pdfjsPromise) {
        pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
    }
    return pdfjsPromise;
}

// 标准字体目录：pdf.mjs 位于 <包>/legacy/build/，字体在 <包>/standard_fonts/
// 必须 / 结尾且用正斜杠（pdfjs 内部按 URL 校验尾斜杠）
function getStandardFontDataUrl() {
    return path.dirname(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).replace(/\\/g, '/') + '/../../standard_fonts/';
}

/**
 * PDF 逐页渲染为 PNG
 * @param {Buffer} pdfBuffer - PDF 文件二进制内容（引擎按 buffer 编码读入的 node.content）
 * @param {number} [scale=2] - 渲染倍率（2 ≈ 192DPI），仅影响清晰度
 * @returns {Promise<Array<{data: Buffer, width: number, height: number}>>} 每页一项，width/height 为页面物理尺寸（pt）
 */
async function pdf2img(pdfBuffer, scale = 2) {
    const pdfjs = await loadPdfjs();

    // useWorkerFetch: Node 环境无 fetch 场景关闭；isEvalSupported: 关闭 eval 渲染路径
    // pdfjs.getDocument: 打开一份 PDF 文档，
    // 返回一个加载任务 PDFDocumentLoadingTask（代码里叫 task）,是 pdfjs 加载解析 PDF 的入口
    const task = pdfjs.getDocument({
        data: new Uint8Array(pdfBuffer),                 //把 Node 的 Buffer 转成 `Uint8Array`，直接把 PDF 的二进制内容喂给 pdfjs
        isEvalSupported: false,                          //控制是否允许 pdfjs 使用 `eval` 做优化
        useWorkerFetch: false,                           //控制 worker 线程读取 CMap、标准字体、WASM 资源时是否使用 `fetch`
        standardFontDataUrl: getStandardFontDataUrl(),   //标准字体目录地址，末尾必须带 `/`,字体文件存在才能正常渲染
    });

    //暂停当前 async 函数，直到这个 .promise 敲定，拿到结果赋值给 doc
    const doc = await task.promise;

    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);                              //根据页码拿到 PDF 页对象 page，拿到单页之后，才能做视口计算、渲染。
        const viewport = page.getViewport({                             //生成一个视口（viewport），决定 “渲染多大”，PDF 页面本身是矢量（pt），渲染到画布前要先确定画布大小
            scale                                                       //渲染倍率。`scale=2` 代表 2 倍放大渲染，图片更清晰
        });                                                             //还有可选 `rotation`、`offsetX`、`offsetY` 等

        const canvas = createCanvas(viewport.width, viewport.height);  //@napi-rs/canvas 的创建画布，不是 pdfjs 接口，给这一页准备一块离屏画布，作为渲染目标
        await page.render({                                            //把 PDF 矢量内容绘制到画布上下文。
            canvasContext: canvas.getContext('2d'),                    //画布 2D 上下文 `canvas.getContext('2d')`，pdfjs 画到这个上面
            viewport                                                   //刚才算出的视口，告诉它按哪个视口渲染。
        }).promise;

        pages.push({
            data: await canvas.encode('png'),                          // 把画布上画好的位图导出为 PNG 二进制 Buffer
            // 渲染尺寸 / scale = 1 倍视口 = 页面 pt 尺寸
            width: Math.round(viewport.width / scale),
            height: Math.round(viewport.height / scale),
        });

        await page.cleanup();                                          // 释放当前这一页在 pdfjs 内部占用的资源
    }

    await task.destroy();                                              // 释放任务占用的资源
    return pages;
}

async function* writingRules(inputArray, outputNodeTemplate, ctx) {
    // 1. 过滤 PDF（content 为 Buffer：引擎按 buffer 编码读取，见 ruleExt2EncMap 的 pdf 白名单）
    const pdfNodes = inputArray.filter(n => n.normExt === 'pdf');
    if (pdfNodes.length === 0) {
        ctx.logWarn('没有可处理的 .pdf 输入文件');
        return;
    }

    // 2. 逐份 PDF 转每页 PNG，每份 yield 一批（引擎逐批落盘）
    for (const node of pdfNodes) {
        ctx.logInfo(`[pdf2img] 转换: ${node.base}`);
        const pages = await pdf2img(node.content);
        ctx.logInfo(`[pdf2img] ${node.base} 共 ${pages.length} 页: ${pages.map(p => `${p.width}x${p.height}pt`).join(', ')}`);
        yield pages.map((p, i) => ({
            ...outputNodeTemplate,
            fileName: `${node.name}_page${i + 1}`,
            normExt: 'png',
            content: p.data,
        }));
    }
}

module.exports = {
    name: 'pdf2img',
    version: '1.0.0',
    process: writingRules,
    description: 'PDF 逐页转 PNG：每页输出 {原文件名}_page{页码}.png，可直接链式给 img2docx 规则',
    notes: '单文件实现；PDF 读取依赖引擎 buffer 编码白名单含 pdf',
    input: {
        normExt: 'pdf'
    },
    output: {
        normExt: 'png',
        format: '每页一张 PNG 图片（scale=2 渲染 ≈192DPI）'
    },
    rely: {
        'pdfjs-dist': '6.5.438',
        '@napi-rs/canvas': '1.2.1'
    }
};
