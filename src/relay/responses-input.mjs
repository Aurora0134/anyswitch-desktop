import { nonEmptyString, ResponsesRequestError } from "./responses-common.mjs";

// Chat accepts file IDs and inline PDFs, but not remote file URLs. Never
// download user-supplied URLs on the relay, or tokenize a binary attachment.
function filePart(part, param) {
  const { file_id, file_url, filename, file_data } = part;
  if (nonEmptyString(file_url)) {
    throw new ResponsesRequestError("Chat cannot fetch file URLs. Supply an uploaded PDF ID or inline file data.", `${param}.file_url`);
  }
  if (nonEmptyString(file_id) && !file_data) return { type: "file", file: { file_id } };
  if (!nonEmptyString(file_data) || file_id) {
    throw new ResponsesRequestError("Specify exactly one of file_id and file_data.", param);
  }
  const header = /^data:([^;,]+)(?:;charset=utf-8)?;base64,/i.exec(file_data);
  const mime = header?.[1].toLowerCase();
  const data = file_data.slice(header?.[0].length ?? 0);
  const name = nonEmptyString(filename) ? filename : "";
  if (!data || /[^A-Za-z0-9+/=]/.test(data) || !/^[^=]*={0,2}$/.test(data) || data.length % 4 === 1) {
    throw new ResponsesRequestError("Invalid base64 file data.", `${param}.file_data`);
  }
  if (mime === "application/pdf" || (!mime && /\.pdf$/i.test(name))) {
    return { type: "file", file: { filename: name || "document.pdf", file_data: header ? file_data : `data:application/pdf;base64,${data}` } };
  }
  if (mime?.startsWith("text/") || mime === "application/json" || (!mime && /\.(txt|md|json|csv|tsv|xml|log)$/i.test(name))) {
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(data, "base64")); }
    catch { throw new ResponsesRequestError("Text file must use UTF-8.", `${param}.file_data`); }
    return { type: "input_text", text: `[File: ${name || "text"}]\n${text}` };
  }
  throw new ResponsesRequestError("Chat requires a PDF or UTF-8 text attachment.", `${param}.file_data`);
}

function prepareItem(item, index) {
  if (item?.type === "item_reference") {
    throw new ResponsesRequestError("Referenced item unavailable. Resend its full contents.", `input[${index}]`);
  }
  if (item?.type === "compaction") {
    throw new ResponsesRequestError("Chat cannot restore an encrypted compaction item. Supply the plaintext summary or full history.", `input[${index}]`);
  }
  const tool = item?.type === "function_call_output" || item?.type === "custom_tool_call_output";
  const key = tool ? "output" : "content";
  const parts = item?.[key];
  if (!Array.isArray(parts) || !parts.some(part => part?.type === "input_file")) return item;
  const converted = parts.map((part, i) => {
    if (part?.type !== "input_file") return part;
    const param = `input[${index}].${key}[${i}]`;
    if (!tool && item.role && item.role !== "user") {
      throw new ResponsesRequestError("Chat supports file inputs only on user messages and tool results.", param);
    }
    const converted = filePart(part, param);
    if (part.prompt_cache_breakpoint) converted.prompt_cache_breakpoint = part.prompt_cache_breakpoint;
    return converted;
  });
  return { ...item, [key]: converted };
}

export function prepareResponseInput(input) {
  return Array.isArray(input) ? input.map(prepareItem) : prepareItem(input, 0);
}
