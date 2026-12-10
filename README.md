# Pi Agent Skill Eval

End-to-end skill evaluation with Pi Coding Agent SDK and Langfuse.

Build an agent with the Pi SDK, run controlled Skill experiments on a versioned Langfuse dataset, and inspect the model and tool calls behind each answer. The included TwinCAT Structured Text case study has 20 Chinese-language prompts for generation, repair, review, scan-cycle reasoning, and scope boundaries.

| Mode | Skill exposure |
| --- | --- |
| `baseline` | Pi starts without the target Skill. |
| `forced` | Pi expands the target Skill via its native `/skill` command. |
| `auto` | Pi can discover the target Skill and decide whether to read it. |

## Quick start

### 1. Install dependencies and configure Pi

Use Git and Node.js 22.19 or later. Run the commands from the root of a Git clone.

```sh
npm ci
npm exec -- pi install npm:@langfuse/pi-observability-plugin@0.1.2
npm exec -- pi
```

In Pi, use `/login` for your provider and `/model` to select a model. The evaluator uses the `defaultProvider` and `defaultModel` saved in Pi's agent `settings.json` along with its thinking configuration. Pi normally keeps this directory at `~/.pi/agent`. Use `PI_CODING_AGENT_DIR` if you want a separate Pi profile for evaluations. [Pi settings](https://docs.pi.dev/latest/settings) · [Langfuse Pi plugin](https://langfuse.com/integrations/developer-tools/pi-agent)

### 2. Configure Langfuse and import the sample

Copy `.env.example` to the ignored `.env` file. Set your project's base URL and public and secret keys. For self-hosted Langfuse, the run needs the Observations v2, Evaluators and Evaluation Rules APIs.

In the Langfuse project, create an empty dataset named `twincat-st-functional` and run these two commands:

```sh
npm run dataset:sync -- datasets/twincat-st-functional.csv
npm run dataset:sync -- datasets/twincat-st-functional.csv --apply
```

The first command previews the changes. The second writes them and verifies the resulting active items. Set up the [example scoring rules](docs/langfuse-evaluation.md) before running if you want Langfuse to create scores. You can also run the experiment with tracing alone.

### 3. Run the same item in all three modes

```sh
npm run eval -- all 1
```

This runs the first item in the selected dataset snapshot once per mode when `EVAL_REPEAT=1`. In Langfuse, open the dataset's experiment runs and select the item to inspect its answer and trace. The terminal prints the trace ID and reports whether the process trajectory is ready.

| Inspect | Where to look |
| --- | --- |
| Answer and raw text | Root experiment observation output, `answer` and `raw_output` |
| Model and tool calls | `Agent Turn` descendants such as `LLM Call` and `TOOL` observations |
| Skill selection | The input of the first model call in `forced`, or a successful read of the target `SKILL.md` in `auto` |
| Trajectory status | Root metadata `trajectory_ready` and output `trajectory_status` |
| Scores | The selected experiment item and its associated observation or trace |

Use `npm run eval -- auto 1` to run only `auto`. Omit the item limit to run the full dataset. For a repeatable comparison across runs, copy the revision timestamp from the Langfuse dataset's version history into `DATASET_VERSION`. When unset, the runner chooses a single as-of timestamp and shares it across all modes and repeats in that invocation.

## One-item verification

The release candidate ran both sample import and all three experiment modes against a self-hosted Langfuse project. Each mode evaluated case `st-001` with Pi SDK 1.5.2, `deepseek-v4-pro`, and high thinking on the same dataset snapshot.

| Mode | Model calls | Tool calls | Skill use evidence | Answer requirements met |
| --- | ---: | ---: | --- | ---: |
| `baseline` | 3 | 2 | No target Skill use observed | 3/3 |
| `forced` | 5 | 5 | Expanded Skill body in the model input | 3/3 |
| `auto` | 5 | 4 | Successful read of the target `SKILL.md` | 3/3 |

All three runs had `trajectory_ready=true`. The scores shown here are from manual review of the answers and trace evidence, recorded in Langfuse through its Scores API. The [example hosted evaluators](docs/langfuse-evaluation.md) can score subsequent runs. This single-case check verifies the workflow and provides no aggregate estimate of Skill effectiveness.

![Redacted trace excerpt for auto mode showing the experiment item, the Pi turn, and the tool call that reads SKILL.md](docs/auto-trace.png)

## How it works

1. [Create the Pi session](src/agent.ts) with an in-memory history and a temporary working directory per item. Reuse the same model, thinking level, and tool configuration across modes.
2. [Start the Langfuse experiment](src/runner.ts) using the pinned dataset and pass only `input.prompt` to the agent. The expected output stays available to the evaluator.
3. Pass the experiment observation's trace context to the Langfuse Pi plugin. The runner executes items serially because the context bridge uses process-wide state.
4. [Collect the trajectory](src/trace-adapter.ts) from the Observations API and check its coverage against Pi events. The result includes the answer, raw output, trajectory, and readiness status. A failed coverage check leaves the underlying trace available for diagnosis.

The runner records the repository commit, the Skill's Git revision, the dataset snapshot, and the effective Pi settings. It requires a clean Git worktree and a tracked `SKILL.md`. Files in `outputs/` and the local `.env` are ignored by Git. Pi tools can read and modify files with your user's permissions. Run trusted Skills and prompts in a dedicated environment.

## Evaluate your own Skill

1. Put the Skill under `skills/<name>/SKILL.md`, set `SKILL_NAME=<name>`, and commit the Skill. Review any referenced scripts before running it.
2. Prepare a CSV with `input`, `expected_output`, and `metadata` JSON columns. Each item must have a nonempty `input.prompt` and unique `metadata.case_id`. Use `expected_output` to describe the requirements that a successful answer should meet. The included sample stores them as a `requirements` list.
3. Create a separate Langfuse dataset and set `DATASET_NAME` to match. Preview the sync against that dataset before applying it. Use `OUTPUT_TYPE=text` for normal prose or `OUTPUT_TYPE=json` for prompts that return a JSON object.
4. Adapt the example scoring rubric, run a one-item comparison, then use the full dataset once the traces and mappings look correct.

To export a snapshot of the active dataset items, run `npm run dataset:export -- outputs/export.csv`. The sync tool previews missing items and requires the separate `--archive-missing` flag before archiving them.

## Third-party Skill

This repository vendors selected files from [SionVerhoef/twincat-st](https://github.com/SionVerhoef/twincat-st). The vendored changelog identifies version 0.6.0. See the [upstream license](skills/twincat-st/LICENSE), [attributions](skills/twincat-st/ATTRIBUTIONS.md), and licenses alongside its example code.

## License

The evaluation code, documentation, and included dataset are available under the [MIT License](LICENSE). Vendored files under `skills/twincat-st/` retain their upstream license terms.

## Author & Contact

I'm [Alfabete-spec](https://github.com/Alfabete-spec). I build tools for Agent evaluation and observability, with a focus on Skill evaluation, reproducible experiments, and execution tracing.

Email [yangzhen_0528@163.com](mailto:yangzhen_0528@163.com).
