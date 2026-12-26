import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { conn } from '../lib/conn.ts';
import { formatFileSize, pathForPrompt, uploadAttachment, type UploadedAttachment } from '../lib/upload.ts';
import { IconFile, IconX } from '../ui/Icons.tsx';

type PromptAttachment = UploadedAttachment & { addedSpace: boolean };

export function usePromptAttachments(
  sid: string,
  input: RefObject<HTMLTextAreaElement | null>,
  setText: Dispatch<SetStateAction<string>>,
) {
  const picker = useRef<HTMLInputElement>(null);
  const previews = useRef(new Set<string>());
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [note, setNote] = useState('');

  const clearPreviews = () => {
    for (const url of previews.current) URL.revokeObjectURL(url);
    previews.current.clear();
  };
  useEffect(() => clearPreviews, []);

  const clearAttachments = () => {
    clearPreviews();
    setAttachments([]);
    setNote('');
  };

  const remove = (attachment: PromptAttachment) => {
    if (attachment.previewUrl) {
      previews.current.delete(attachment.previewUrl);
      URL.revokeObjectURL(attachment.previewUrl);
    }
    setAttachments((list) => list.filter((item) => item !== attachment));
    const path = pathForPrompt(attachment.path);
    setText((current) => {
      const at = current.indexOf(path);
      if (at < 0) return current;
      const start = attachment.addedSpace && current[at - 1] === ' ' ? at - 1 : at;
      const end = at + path.length;
      return current.slice(0, start) + current.slice(end + (current[end] === ' ' ? 1 : 0));
    });
    setNote('');
  };

  const uploadFiles = async (files: File[]) => {
    if (!files.length || uploading) return;
    setUploading(true);
    setNote('正在上传附件…');
    let added = 0;
    for (const file of files) {
      if (!input.current) return;
      try {
        const item = await uploadAttachment(sid, file);
        const el = input.current;
        if (!el) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
          return;
        }
        if (item.previewUrl) previews.current.add(item.previewUrl);
        // 上传期间仍可编辑，路径插在完成时的光标处，保留多行正文和缩进。
        const at = el.selectionStart;
        const addedSpace = at > 0 && !/\s/.test(el.value[at - 1]!);
        const insertion = `${addedSpace ? ' ' : ''}${pathForPrompt(item.path)} `;
        setAttachments((list) => [...list, { ...item, addedSpace }]);
        setText((current) => current.slice(0, at) + insertion + current.slice(at));
        added++;
      } catch (error) {
        if (input.current) conn.notify('error', `${file.name}：${(error as Error).message}`);
      }
    }
    setUploading(false);
    if (added < files.length) setNote(`${files.length - added} 个附件上传失败，请重新选择`);
    else setNote(added > 1 ? `已添加 ${added} 个附件` : '已添加附件');
  };

  const tray = (
    <>
      <input ref={picker} type="file" multiple hidden onChange={(event) => {
        void uploadFiles(Array.from(event.target.files ?? []));
        event.target.value = '';
      }} />
      {attachments.length > 0 && (
        <div className="k-att-tray" aria-label="已添加的附件">
          {attachments.map((att) => (
            <span key={att.path} className="k-att-chip" title={att.path}>
              {att.previewUrl ? <img src={att.previewUrl} alt="" className="k-att-thumb" /> : <span className="k-att-ic"><IconFile size={13} /></span>}
              <span className="k-att-name truncate">{att.name}</span>
              <span className="k-att-size">{formatFileSize(att.size)}</span>
              <button type="button" className="k-att-del" aria-label={`移除附件 ${att.name}`} onClick={() => remove(att)}>
                <IconX size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
    </>
  );
  return { uploading, uploadFiles, chooseFiles: () => picker.current?.click(), clearAttachments, tray, note, setNote };
}
