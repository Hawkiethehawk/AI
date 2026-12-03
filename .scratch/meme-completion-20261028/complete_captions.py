"""Generate missing captions in an isolated pack snapshot; never send messages."""
import asyncio
import copy
import hashlib
import json
import logging
import os
from pathlib import Path
import shutil
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, "/AstrBot")
PACK = "blue-fat-fish-meme-pack"
LIVE = Path("/AstrBot/data/plugin_data/meme_manager")
JOB = Path(sys.argv[1]).resolve()
MODE = sys.argv[2]
WORK = JOB / "work"
STAGE = WORK / "packs" / PACK


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temp, path)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def clone_file(source, target):
    source, target = Path(source), Path(target)
    if source.suffix.lower() in {".png", ".gif", ".webp", ".jpg", ".jpeg", ".bmp"}:
        os.link(source, target)
    else:
        shutil.copy2(source, target)
    return str(target)


async def main():
    from astrbot.core.provider.sources.openai_source import ProviderOpenAIOfficial
    from astrbot.core.provider.sources.openai_embedding_source import OpenAIEmbeddingProvider
    from data.plugins.astrbot_plugin_meme_manager.backend.semantic.task import SemanticTaskManager
    from data.plugins.astrbot_plugin_meme_manager.backend.semantic.storage import load_metadata, save_metadata, load_category_descriptions
    from data.plugins.astrbot_plugin_meme_manager.backend.semantic.models import semantic_caption_is_complete, utc_now
    from data.plugins.astrbot_plugin_meme_manager.backend.semantic.index import EmbeddingAdapter, build_index
    from data.plugins.astrbot_plugin_meme_manager.backend.semantic.caption import _remember_caption_output_mode
    logging.getLogger().setLevel(logging.ERROR)
    conf = read(Path("/AstrBot/data/cmd_config.json"))
    plugin_conf = read(Path("/AstrBot/data/config/astrbot_plugin_meme_manager_config.json"))
    vision_id = plugin_conf["semantic"]["vision_provider_id"]
    embedding_id = plugin_conf["semantic"]["embedding_provider_id"]
    model = next(x for x in conf["provider"] if x["id"] == vision_id)
    source = next(x for x in conf["provider_sources"] if x["id"] == model["provider_source_id"])
    vision_config = {**source, **model, "timeout": 120}
    vision_config["custom_extra_body"] = {**vision_config.get("custom_extra_body", {}), "reasoning_effort": "low", "temperature": 0}
    vision = ProviderOpenAIOfficial(vision_config, conf["provider_settings"])
    embedding = None

    class Context:
        def get_provider_by_id(self, provider_id):
            return vision if provider_id == vision_id else embedding if provider_id == embedding_id else None

        async def llm_generate(self, *, chat_provider_id, tools=None, **kwargs):
            assert chat_provider_id == vision_id
            return await asyncio.wait_for(vision.text_chat(func_tool=tools, request_max_retries=0, **kwargs), timeout=135)

    context = Context()
    _remember_caption_output_mode(context, vision_id, "json")
    manager = SemanticTaskManager(WORK, context=context, config={"vision_provider_id": vision_id, "embedding_provider_id": embedding_id})
    try:
        write(JOB / (MODE + ".exit.json"), {"exit_code": None, "state": "running"})
        if not STAGE.exists():
            JOB.mkdir(mode=0o700, parents=True, exist_ok=True)
            STAGE.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(LIVE / "packs" / PACK, STAGE, copy_function=clone_file)
            baseline = read(STAGE / "semantic_metadata.json")
            write(JOB / "baseline.json", baseline)
        baseline = read(JOB / "baseline.json")
        metadata = load_metadata(STAGE)
        targets = [key for key, item in baseline["images"].items() if not semantic_caption_is_complete(item) and not item.get("manual_override") and item.get("provenance") not in {"manual", "mixed"}]
        manager._pause_events[PACK] = asyncio.Event()
        manager._pause_events[PACK].set()
        if MODE in {"sample", "full"}:
            previous_state = manager._load_state(PACK)
            manager._save_state(PACK, {"task_status": "running", "task_phase": "captioning", "mode": "caption_only", "concurrency": 5, "started_at": previous_state.get("started_at") or utc_now(), "active_items": [], "token_usage": previous_state.get("token_usage") or {"input": 0, "output": 0, "total": 0, "calls": 0}, "vision_calls": previous_state.get("vision_calls", 0)})

        def progress(phase):
            rows = [metadata["images"][key] for key in targets if key in metadata["images"]]
            value = {"phase": phase, "pack": PACK, "targets": len(targets), "done": sum(semantic_caption_is_complete(x) for x in rows), "failed": sum(x.get("caption_status") == "failed" for x in rows), "needs_review": sum(x.get("category_review_status") == "needs_review" and semantic_caption_is_complete(x) for x in rows), "updated_at": utc_now()}
            write(JOB / "progress.json", value)
            print(json.dumps(value), flush=True)
            return value

        if MODE in {"sample", "full"}:
            pending = [key for key in targets if not semantic_caption_is_complete(metadata["images"][key])]
            if MODE == "sample":
                chosen, suffixes = [], set()
                for key in pending:
                    suffix = Path(metadata["images"][key]["relative_path"]).suffix.lower()
                    if suffix not in suffixes:
                        chosen.append(key)
                        suffixes.add(suffix)
                    if len(chosen) == 3:
                        break
                chosen += [key for key in pending if key not in chosen][:3 - len(chosen)]
                pending = chosen
            descriptions = load_category_descriptions(STAGE)
            categories = {path.name: str(descriptions.get(path.name) or "") for path in (STAGE / "memes").iterdir() if path.is_dir() and path.name != "needs_review"}
            semaphore = asyncio.Semaphore(5 if MODE == "full" else 1)
            completed = 0

            async def process(key):
                nonlocal completed
                await manager._process_caption_item(PACK, STAGE, metadata, key, metadata["images"][key], vision_id, categories, False, semaphore)
                completed += 1
                if MODE == "sample" or completed % 10 == 0:
                    progress(MODE)

            await asyncio.gather(*(process(key) for key in pending))
            result = progress(MODE + "_finished")
            manager._save_state(PACK, {**manager._load_state(PACK), "task_status": "completed" if not result["failed"] else "completed_with_errors", "task_phase": "finished", "active_items": [], "finished_at": utc_now()})
            if MODE == "sample" and any(not semantic_caption_is_complete(metadata["images"][key]) for key in pending):
                raise RuntimeError("sample_caption_failed")
            return

        if MODE != "sync":
            raise ValueError("Unsupported mode")
        live_pack = LIVE / "packs" / PACK
        live_meta = live_pack / "semantic_metadata.json"
        live_index = LIVE / "semantic_indexes" / PACK
        live_manifest = live_index / "index_manifest.json"
        source_meta_sha, source_index_sha = digest(live_meta), digest(live_manifest)
        current = read(live_meta)
        manifest = read(live_manifest)
        stage_index = WORK / "semantic_indexes" / PACK
        stage_index.mkdir(parents=True, exist_ok=True)
        shutil.copy2(live_index / manifest["index_file"], stage_index / manifest["index_file"])
        shutil.copy2(live_manifest, stage_index / "index_manifest.json")
        for item in current["images"].values():
            rel = item.get("relative_path")
            if not rel:
                continue
            target = STAGE / rel
            if not target.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                clone_file(live_pack / rel, target)
        if source_meta_sha != digest(live_meta) or source_index_sha != digest(live_manifest):
            raise RuntimeError("live_snapshot_changed_retry_sync")
        merged, conflicts = [], []
        for key in targets:
            generated = metadata["images"].get(key, {})
            live_item = current["images"].get(key)
            if not semantic_caption_is_complete(generated):
                continue
            if live_item != baseline["images"].get(key):
                conflicts.append(key)
                continue
            current["images"][key] = copy.deepcopy(generated)
            merged.append(key)
        save_metadata(STAGE, current)
        embedding_model = next(x for x in conf["provider"] if x["id"] == embedding_id)
        embedding = OpenAIEmbeddingProvider(embedding_model, conf["provider_settings"])
        adapter = EmbeddingAdapter(embedding, embedding_id)
        built = await build_index(STAGE, WORK, PACK, adapter, force=False, incremental_only=True)
        final_meta = read(STAGE / "semantic_metadata.json")
        final_manifest = read(stage_index / "index_manifest.json")
        eligible_total = sum(x.get("category") != "needs_review" and semantic_caption_is_complete(x) for x in final_meta["images"].values())
        assert final_manifest["item_count"] == eligible_total, "incomplete_embedding_index"
        report = {"pack": PACK, "source_metadata_sha256": source_meta_sha, "source_manifest_sha256": source_index_sha, "merged": len(merged), "conflicts": len(conflicts), "conflict_ids": conflicts, "vectors": final_manifest["item_count"], "dimension": final_manifest["embedding_dimension"], "new_index_file": final_manifest["index_file"], "staged_metadata_sha256": digest(STAGE / "semantic_metadata.json"), "staged_manifest_sha256": digest(stage_index / "index_manifest.json"), "metadata_total": len(final_meta["images"]), "caption_done": sum(x.get("caption_status") == "done" for x in final_meta["images"].values()), "eligible_total": eligible_total, "built": built}
        write(JOB / "ready.json", report)
        print(json.dumps({key: value for key, value in report.items() if key not in {"built", "conflict_ids"}}), flush=True)
    finally:
        await vision.terminate()
        if embedding:
            await embedding.terminate()


try:
    asyncio.run(main())
except Exception as exc:
    print("JOB_ERROR", type(exc).__name__, flush=True)
    write(JOB / (MODE + ".exit.json"), {"exit_code": 2, "error_type": type(exc).__name__})
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(2)
write(JOB / (MODE + ".exit.json"), {"exit_code": 0})
sys.stdout.flush()
sys.stderr.flush()
os._exit(0)
