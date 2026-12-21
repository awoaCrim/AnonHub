/** A stand-in for iptables that remembers its rules: -C and -D exit 1 for a rule that is not there, like the real one. */
export function iptablesMock() {
  const rules = new Set();
  return (args) => {
    const [operation, chain, ...rest] = args.filter((arg, index) => !(arg === "-w" && index === 0));
    const key = [chain, ...(operation === "-I" ? rest.slice(1) : rest)].join(" ");
    if (operation === "-I") rules.add(key);
    else if (!rules.has(key)) throw Object.assign(new Error("absent"), { exitCode: 1 });
    else if (operation === "-D") rules.delete(key);
    return "";
  };
}
