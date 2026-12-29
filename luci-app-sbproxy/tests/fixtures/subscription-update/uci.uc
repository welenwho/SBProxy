import { readfile, writefile } from 'fs';

export function cursor() {
	const path = getenv('TEST_ROOT') + '/config.json';
	const sections = json(readfile(path));
	let dirty = false;
	return {
		load: () => true,
		get: (config, name, option) => sections[name]?.[option || '.type'],
		get_first: (config, kind) => filter(keys(sections), (name) => sections[name]['.type'] === kind)[0],
		foreach: (config, kind, fn) => {
			for (let name in keys(sections))
				if (sections[name]?.['.type'] === kind)
					fn({ ...sections[name], '.name': name });
			return true;
		},
		set: (config, name, key, value) => {
			if (value === null && !sections[name])
				sections[name] = { '.type': key };
			else if (value !== null)
				sections[name][key] = value;
			dirty = true;
			return true;
		},
		delete: (config, name, key) => {
			if (key)
				delete sections[name][key];
			else
				delete sections[name];
			dirty = true;
			return true;
		},
		changes: () => dirty ? { dirty } : {},
		commit: () => writefile(path, sprintf('%J', sections)) > 0
	};
}
