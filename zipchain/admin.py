# Admin CLI for adding archives/merch/wallets. It only touches JSON + zip files
# under data/, so you never have to edit the actual chain code.
#   admin.py make-samples
#   admin.py gen-reserved --count 69
#   admin.py add-item    --id merch-009 --name "Hoodie" --type physical --price 60
#   admin.py add-archive --file path/to/lib.zip --id lib9 --item merch-009 --secret CODE9
#   admin.py list

import argparse
import os
import shutil
import zipfile

from zipchain import store
from zipchain.wallet import generate_wallets

DEFAULT_CATALOGUE = [
    {"id": "art-001", "name": "Limited-run art print #1",
     "description": "Signed A3 giclee print, edition of 50.", "type": "physical", "price_aud": 80.0},
    {"id": "art-002", "name": "Digital artwork pack",
     "description": "High-resolution digital art bundle.", "type": "digital", "price_aud": 25.0},
    {"id": "merch-001", "name": "Branded apparel - tee",
     "description": "Organic cotton t-shirt with the project logo.", "type": "physical", "price_aud": 35.0},
]


def cmd_make_samples(args):
    catalogue = store.load_catalogue() or DEFAULT_CATALOGUE
    store.save_json(store.CATALOGUE_PATH, catalogue)
    os.makedirs(store.ARCHIVES_DIR, exist_ok=True)
    index = store.load_archives_index()
    for i in range(1, args.count + 1):
        archive_id = f"lib{i}"
        filename = f"{archive_id}.zip"
        path = store.archive_path(filename)
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
            for j in range(3):
                zf.writestr(f"data_{j}.bin", os.urandom(2048))
            zf.writestr("readme.txt", f"ZipChain sample archive {archive_id}\n")
        item = catalogue[(i - 1) % len(catalogue)]
        index[archive_id] = {
            "file": filename,
            "item_id": item["id"],
            "payload_secret": f"PRIZE-{archive_id}-{os.urandom(3).hex().upper()}",
        }
        print(f"  + archive {archive_id} -> {filename}  (prize: {item['name']})")
    store.save_archives_index(index)
    print(f"done. {args.count} sample archive(s) registered. catalogue has {len(catalogue)} item(s).")


def cmd_gen_reserved(args):
    wallets = generate_wallets(args.count)
    store.save_json(store.RESERVED_PATH, wallets)
    print(f"generated {args.count} reserved wallets -> {store.RESERVED_PATH}")
    print("KEEP THIS FILE PRIVATE: it contains the secret keys.")


def cmd_add_item(args):
    catalogue = store.load_catalogue()
    if any(i["id"] == args.id for i in catalogue):
        print(f"item id '{args.id}' already exists; aborting.")
        return
    catalogue.append({
        "id": args.id, "name": args.name,
        "description": args.desc or "", "type": args.type, "price_aud": args.price,
    })
    store.save_json(store.CATALOGUE_PATH, catalogue)
    print(f"added catalogue item '{args.id}'.")


def cmd_add_archive(args):
    if not os.path.exists(args.file):
        print(f"file not found: {args.file}")
        return
    if not zipfile.is_zipfile(args.file):
        print(f"not a valid .zip file: {args.file}")
        return
    catalogue = store.load_catalogue()
    if not any(i["id"] == args.item for i in catalogue):
        print(f"warning: item_id '{args.item}' is not in the catalogue yet.")
    os.makedirs(store.ARCHIVES_DIR, exist_ok=True)
    filename = f"{args.id}.zip"
    shutil.copyfile(args.file, store.archive_path(filename))
    index = store.load_archives_index()
    index[args.id] = {
        "file": filename,
        "item_id": args.item,
        "payload_secret": args.secret or f"PRIZE-{args.id}",
    }
    store.save_archives_index(index)
    print(f"registered archive '{args.id}' -> {filename} (prize item: {args.item}).")


def cmd_list(args):
    catalogue = store.load_catalogue()
    index = store.load_archives_index()
    reserved = store.load_json(store.RESERVED_PATH, [])
    print(f"reserved wallets : {len(reserved)}")
    print(f"catalogue items  : {len(catalogue)}")
    for i in catalogue:
        print(f"    - {i['id']:10} {i['name']} ({i['type']}, ${i['price_aud']})")
    print(f"archives         : {len(index)}")
    for aid, e in sorted(index.items()):
        print(f"    - {aid:8} file={e['file']} prize={e['item_id']}")


def main():
    ap = argparse.ArgumentParser(description="ZipChain admin")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("make-samples", help="create sample archives + catalogue")
    p.add_argument("--count", type=int, default=3)
    p.set_defaults(func=cmd_make_samples)

    p = sub.add_parser("gen-reserved", help="generate reserved (premine) wallets")
    p.add_argument("--count", type=int, default=69)
    p.set_defaults(func=cmd_gen_reserved)

    p = sub.add_parser("add-item", help="add a merchandise/art item")
    p.add_argument("--id", required=True)
    p.add_argument("--name", required=True)
    p.add_argument("--desc", default="")
    p.add_argument("--type", choices=["physical", "digital"], default="physical")
    p.add_argument("--price", type=float, default=0.0)
    p.set_defaults(func=cmd_add_item)

    p = sub.add_parser("add-archive", help="register a .zip archive as a puzzle")
    p.add_argument("--file", required=True)
    p.add_argument("--id", required=True)
    p.add_argument("--item", required=True)
    p.add_argument("--secret", default=None)
    p.set_defaults(func=cmd_add_archive)

    p = sub.add_parser("list", help="show current archives, catalogue, reserved wallets")
    p.set_defaults(func=cmd_list)

    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
