---
name: pdf-tools
description: 当用户需要对PDF文件进行操作时使用此技能。支持合并、拆分、旋转、OCR识别、文本提取、表格提取、添加水印、加密解密等。
metadata:
  triggers: "pdf,PDF,合并PDF,拆分PDF,OCR,扫描件"
---
# pdf-tools

PDF 文件处理技能。使用 PyMuPDF / pdfplumber / ocrmypdf 等工具完成各种 PDF 操作。

## 支持的操作
- 合并多个 PDF
- 拆分 PDF（按页、按范围）
- OCR 扫描件（中英文混合）
- 提取文本和表格
- 添加水印、页眉页脚
- 加密/解密
