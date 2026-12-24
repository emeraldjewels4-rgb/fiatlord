# where stuff lives on disk + tiny json helpers.
#   config.json                - chain/token config
#   data/catalogue.json        - merch + art
#   data/archives_index.json   - the zip library (archive_id -> file/item/secret)
#   data/archives/*.zip        - the actual archives
#   data/reserved_wallets.json - premine wallets
#   data/chain_<port>.json     - per-node saved chain

import json
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "data")
ARCHIVES_DIR = os.path.join(DATA_DIR, "archives")

CONFIG_PATH = os.path.join(ROOT, "config.json")
CATALOGUE_PATH = os.path.join(DATA_DIR, "catalogue.json")
ARCHIVES_INDEX_PATH = os.path.join(DATA_DIR, "archives_index.json")
RESERVED_PATH = os.path.join(DATA_DIR, "reserved_wallets.json")


def load_json(path, default):
    if not os.path.exists(path):
        return default
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def save_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=2)


def load_config():
    return load_json(CONFIG_PATH, {})


def load_catalogue():
    return load_json(CATALOGUE_PATH, [])


def load_archives_index():
    return load_json(ARCHIVES_INDEX_PATH, {})


def save_archives_index(index):
    save_json(ARCHIVES_INDEX_PATH, index)


def archive_path(filename):
    return os.path.join(ARCHIVES_DIR, filename)


def chain_path(port):
    return os.path.join(DATA_DIR, f"chain_{port}.json")
