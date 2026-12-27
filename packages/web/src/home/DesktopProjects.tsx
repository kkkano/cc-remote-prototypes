import type { AntigravityInfo } from '@ccremote/protocol';
import { IconChat, IconCheck, IconFolder } from '../ui/Icons.tsx';

type Project = AntigravityInfo['projects'][number];

export function ProjectLabel({ project }: { project?: Project }) {
  const outside = project?.id === 'outside-of-project';
  return (
    <>
      <span className={`desktop-folder${outside ? ' outside' : ''}`}>
        {outside ? <IconChat size={19} /> : <IconFolder size={20} />}
      </span>
      <span className="stack">
        <span className="truncate">{project?.name ?? '选择桌面项目'}</span>
        {project?.cwd && <small className="truncate" title={project.cwd}>{project.cwd}</small>}
      </span>
    </>
  );
}

export function DesktopProjects({ projects, selected, onSelect }: {
  projects: Project[];
  selected?: Project;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="desktop-projects">
      {projects.map((p) => (
        <button key={p.id} type="button" className="desktop-option" aria-pressed={p.id === selected?.id}
          data-autofocus={p.id === selected?.id || undefined} onClick={() => onSelect(p.id)}>
          <ProjectLabel project={p} />
          {p.id === selected?.id && <IconCheck size={17} />}
        </button>
      ))}
    </div>
  );
}
