"""A/B benchmark of one model on an OpenAI-compatible server: the same questions, once per arm.

  python bench-ab.py run --url http://127.0.0.1:8000 --model <id> --out muse-engine-0.1.97.json
  python bench-ab.py compare muse-engine-0.1.97.json muse-engine-0.1.98.json

Temperature 0, prompts from a seeded generator, one warm-up. It refuses to replace a result, and to start while the
server works for somebody else. Every long prompt is new to the server, so its reading speed is real; one that came from
the cache anyway is shown as "cached" and must not be compared. The timings are the engine's own if it sends any.
"""
import argparse, json, random, statistics, sys, time, urllib.request
from datetime import datetime
from pathlib import Path

WORDS = ('alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra '
         'tango uniform victor whiskey xray yankee zulu system kernel buffer router packet ledger margin canvas orbit pivot signal').split()


def text(lines, seed):
    pick = random.Random(seed)
    # The seed stands at the very beginning: a cache compares from the start.
    return f'Archive {seed}.\n' + '\n'.join(f'DOC {n:06d}: ' + ' '.join(pick.choice(WORDS) for _ in range(12)) for n in range(lines))


def ask(url, body, timeout=1800):
    request = urllib.request.Request(url, json.dumps(body).encode(), {'Content-Type': 'application/json'})
    began = time.time()
    with urllib.request.urlopen(request, timeout=timeout) as answer:
        return json.load(answer), time.time() - began


def busy(url):
    """Whether the server says that it is at work. Servers without /slots do not say."""
    try:
        with urllib.request.urlopen(url + '/slots', timeout=5) as answer:
            slots = json.load(answer)
    except (OSError, ValueError):
        return False
    return isinstance(slots, list) and any(isinstance(slot, dict) and slot.get('is_processing') for slot in slots)


def run(args):
    out = Path(args.out)
    if out.exists():
        raise SystemExit(f'{out} exists. Take a name with model and version.')
    if busy(args.url):
        raise SystemExit('The server is at work for somebody else. Wait: together, both results would be wrong.')
    chat = args.url + '/v1/chat/completions'
    question = lambda content, limit: {'model': args.model, 'messages': [{'role': 'user', 'content': content}], 'max_tokens': limit, 'temperature': 0}
    ask(chat, question('Say hi.', 1))
    cases = [('write', lambda n: f'Write 400 words about a lighthouse keeper on island number {n}.', 512),
             ('code', lambda n: f'Write a Python function that checks brackets, variant {n}, with a docstring and three tests.', 512),
             ('read', lambda n: text(args.lines, n) + '\n\nWhat is the number of the last DOC? Only the number.', 64)]
    rows = []
    for name, prompt, limit in cases:
        for repeat in range(1, args.repeats + 1):
            answer, wall = ask(chat, question(prompt(repeat), limit))
            timing, usage = answer.get('timings') or {}, answer.get('usage') or {}
            length = usage.get('prompt_tokens') or 0
            read = timing.get('prompt_n', timing.get('prompt_tokens'))
            wrote = timing.get('predicted_n', timing.get('predicted_tokens', usage.get('completion_tokens')))
            speed = lambda count, ms: round(count * 1000 / ms, 1) if count and ms else None
            row = {'case': name, 'repeat': repeat, 'seconds': round(wall, 2), 'prompt': length, 'really_read': read, 'written': wrote,
                   'reads': speed(read, timing.get('prompt_ms')), 'writes': speed(wrote, timing.get('predicted_ms')),
                   # What the engine does not explain is time in the queue, behind somebody else.
                   'waited': round(max(0, wall - (timing.get('prompt_ms', 0) + timing.get('predicted_ms', 0)) / 1000), 2) if timing else None,
                   'raw': timing}
            row['cached'] = bool(name == 'read' and read is not None and read < 0.9 * length)
            rows.append(row)
            print(name, repeat, {key: value for key, value in row.items() if key not in ('case', 'repeat', 'raw')}, flush=True)
    warnings = []
    if any(row['cached'] for row in rows):
        warnings.append('a long prompt came from the cache: its reading speed was not measured')
    if any((row['waited'] or 0) > 1 for row in rows):
        warnings.append('answers had to wait for more than a second: somebody else used the server')
    if not any(row['raw'] for row in rows):
        warnings.append('the engine sends no timings: only the total seconds count')
    with open(out, 'x', encoding='utf-8') as file:
        json.dump({'model': args.model, 'url': args.url, 'lines': args.lines, 'made': datetime.now().isoformat(timespec='seconds'), 'warnings': warnings, 'rows': rows}, file, indent=1)
    print('\n'.join(f'WARNING: {warning}' for warning in warnings) or 'clean', '\nwritten:', out)
    return 1 if warnings else 0


def compare(args):
    arms = [json.loads(Path(name).read_text(encoding='utf-8')) for name in (args.old, args.new)]
    if arms[0]['lines'] != arms[1]['lines']:
        raise SystemExit('The two were asked different questions (--lines).')
    middle = lambda arm, case, key: (lambda values: statistics.mean(values) if values else None)([row[key] for row in arm['rows'] if row['case'] == case and row[key] and not (key == 'reads' and row['cached'])])
    spread = lambda arm, case, key: (lambda values: (max(values) - min(values)) / statistics.mean(values) * 100 if len(values) > 1 else 0)([row[key] for row in arm['rows'] if row['case'] == case and row[key]])
    for case, key, label in (('read', 'reads', 'reads tokens/s'), ('write', 'writes', 'writes text tokens/s'), ('code', 'writes', 'writes code tokens/s')):
        old, new = (middle(arm, case, key) for arm in arms)
        noise = max(spread(arm, case, key) for arm in arms)
        print(f'{label:21}', 'not measured in both' if not old or not new else f'{old:9.1f} -> {new:9.1f}  {(new / old - 1) * 100:+.1f} %   (repeats differ by up to {noise:.1f} %)')
    for name, arm in zip((args.old, args.new), arms):
        for warning in arm['warnings']:
            print(f'WARNING {Path(name).name}: {warning}')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest='command', required=True)
    one = commands.add_parser('run')
    for name in ('--url', '--model', '--out'):
        one.add_argument(name, required=True)
    one.add_argument('--repeats', type=int, default=3)
    one.add_argument('--lines', type=int, default=1300, help='of the long prompt; 1300 are 30,000 to 40,000 tokens')
    two = commands.add_parser('compare')
    two.add_argument('old')
    two.add_argument('new')
    args = parser.parse_args()
    sys.exit(run(args) if args.command == 'run' else compare(args))


if __name__ == '__main__':
    main()
