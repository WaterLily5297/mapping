"""The V33 arranger: a column model built from V32's own layers.

V32 writes every note as one left-to-right token stream (time, snap, column, type, ...),
so each column is chosen without seeing the notes that follow. The arranger changes
that decision inside the model:

    audio window --V32 encoder--> audio states ─┐ (cross-attention in every layer)
    skeleton notes --features--> NOTE ENCODER (bidirectional) --> note states
    note states + previous columns --> COLUMN DECODER (causal over notes) --> column logits
                                                         └─ LN/chord legality mask (ArrangementState)

* One position per note head (releases and sustains follow their head), so a 16 s
  window is ~50-400 positions instead of ~2500 tokens.
* The note encoder sees the whole window's rhythm in both directions: future notes,
  chord sizes, LN durations, beat and measure phase, the number of active holds.
* The column decoder is autoregressive over notes, so chord shapes and hand patterns
  depend on earlier choices, and decoding is restricted to legal columns.
* Both stacks have exactly V32's decoder-layer shape (self-attention, cross-attention
  to the audio encoder, FFN, RMSNorm). ``init_from_v32`` copies V32 decoder layers into
  them; the audio encoder is V32's encoder. Nothing is written back to V32.

Inputs are column-free by construction (``NoteFeatures`` has no column field), and the
legality mask is computed from the arranger's own previous choices, never from targets.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import torch
import torch.nn as nn
import torch.nn.functional as F

MAX_KEYS = 18
NO_COLUMN = MAX_KEYS          # "no previous column" / prefix padding id
N_SNAP = 17                   # upstream SNAPPING values 0..16
FEATURE_DIM = 40              # continuous features per note (see notes_to_features)


@dataclass
class ArrangerConfig:
    d_model: int = 768
    heads: int = 12
    ffn: int = 3072
    encoder_layers: int = 4
    decoder_layers: int = 4
    dropout: float = 0.1
    activation: str = "gelu"
    rope_theta: float = 10000.0
    max_keys: int = MAX_KEYS
    extra: dict = field(default_factory=dict)


class RMSNorm(nn.Module):
    def __init__(self, dim: int, eps: float = 1e-6):
        super().__init__()
        self.weight = nn.Parameter(torch.ones(dim))
        self.eps = eps

    def forward(self, x):
        return x * torch.rsqrt(x.pow(2).mean(-1, keepdim=True) + self.eps) * self.weight


def rope(x: torch.Tensor, theta: float) -> torch.Tensor:
    """Rotary position embedding over the sequence axis of (B, H, L, Dh)."""
    b, h, length, d = x.shape
    half = d // 2
    freqs = theta ** (-torch.arange(half, device=x.device, dtype=torch.float32) / half)
    ang = torch.arange(length, device=x.device, dtype=torch.float32)[:, None] * freqs[None]
    cos, sin = ang.cos().to(x.dtype), ang.sin().to(x.dtype)
    x1, x2 = x[..., :half], x[..., half:2 * half]
    out = torch.cat([x1 * cos - x2 * sin, x1 * sin + x2 * cos], dim=-1)
    return torch.cat([out, x[..., 2 * half:]], dim=-1) if d > 2 * half else out


class Attention(nn.Module):
    """Parameter names match VarWhisperAttention (Wqkv / Wq+Wkv / Wo) so V32 weights load directly."""

    def __init__(self, d: int, heads: int, cross: bool, theta: float, dropout: float):
        super().__init__()
        self.h, self.cross, self.theta, self.dropout = heads, cross, theta, dropout
        if cross:
            self.Wq = nn.Linear(d, d)
            self.Wkv = nn.Linear(d, 2 * d)
        else:
            self.Wqkv = nn.Linear(d, 3 * d)
        self.Wo = nn.Linear(d, d)

    def forward(self, x, memory=None, causal=False, key_padding=None):
        b, n, d = x.shape
        if self.cross:
            q = self.Wq(x)
            k, v = self.Wkv(memory).chunk(2, dim=-1)
        else:
            q, k, v = self.Wqkv(x).chunk(3, dim=-1)
        split = lambda t: t.view(b, t.shape[1], self.h, d // self.h).transpose(1, 2)  # noqa: E731
        q, k, v = split(q), split(k), split(v)
        if not self.cross:
            q, k = rope(q, self.theta), rope(k, self.theta)
        mask = None
        if key_padding is not None:  # True = padding
            mask = ~key_padding[:, None, None, :]
            if causal:
                mask = mask & torch.ones(n, n, dtype=torch.bool, device=x.device).tril()[None, None]
                causal = False
        out = F.scaled_dot_product_attention(q, k, v, attn_mask=mask, is_causal=causal,
                                             dropout_p=self.dropout if self.training else 0.0)
        return self.Wo(out.transpose(1, 2).reshape(b, n, d))


class Layer(nn.Module):
    """Same parameters as VarWhisperDecoderLayer; ``causal`` decides the self-attention direction."""

    def __init__(self, c: ArrangerConfig, causal: bool):
        super().__init__()
        self.causal = causal
        self.self_attn = Attention(c.d_model, c.heads, False, c.rope_theta, c.dropout)
        self.self_attn_layer_norm = RMSNorm(c.d_model)
        self.cross_attn = Attention(c.d_model, c.heads, True, c.rope_theta, c.dropout)
        self.cross_attn_layer_norm = RMSNorm(c.d_model)
        self.fc1 = nn.Linear(c.d_model, c.ffn)
        self.fc2 = nn.Linear(c.ffn, c.d_model)
        self.final_layer_norm = RMSNorm(c.d_model)
        self.act = getattr(F, c.activation)
        self.drop = nn.Dropout(c.dropout)

    def forward(self, x, memory, pad=None, memory_pad=None):
        x = x + self.drop(self.self_attn(self.self_attn_layer_norm(x), causal=self.causal, key_padding=pad))
        x = x + self.drop(self.cross_attn(self.cross_attn_layer_norm(x), memory=memory, key_padding=memory_pad))
        return x + self.drop(self.fc2(self.act(self.fc1(self.final_layer_norm(x)))))


class Arranger(nn.Module):
    def __init__(self, c: ArrangerConfig):
        super().__init__()
        self.config = c
        d = c.d_model
        self.feature_proj = nn.Sequential(nn.Linear(FEATURE_DIM, d), nn.GELU(), nn.Linear(d, d))
        self.snap_emb = nn.Embedding(N_SNAP, d)
        self.kind_emb = nn.Embedding(2, d)                 # note, hold
        self.keys_emb = nn.Embedding(c.max_keys + 1, d)    # key count
        self.role_emb = nn.Embedding(3, d)                  # 0 predict, 1 prefix (column fixed), 2 lookahead (rhythm only)
        self.col_emb = nn.Embedding(c.max_keys + 1, d)     # previous note's column, NO_COLUMN at start
        self.fixed_col_emb = nn.Embedding(c.max_keys + 1, d)  # a prefix note's own column
        self.encoder = nn.ModuleList(Layer(c, causal=False) for _ in range(c.encoder_layers))
        self.decoder = nn.ModuleList(Layer(c, causal=True) for _ in range(c.decoder_layers))
        self.enc_norm = RMSNorm(d)
        self.dec_norm = RMSNorm(d)
        self.head = nn.Linear(d, c.max_keys)

    def encode_notes(self, batch: dict, audio: torch.Tensor, audio_pad=None) -> torch.Tensor:
        """Column-free note states. Prefix notes may add their (already fixed) column."""
        x = (self.feature_proj(batch["features"]) + self.snap_emb(batch["snap"]) + self.kind_emb(batch["kind"])
             + self.keys_emb(batch["keys"])[:, None]
             + self.role_emb(batch["prefix"].long() + 2 * batch["context"].long())
             + self.fixed_col_emb(batch["fixed_col"]))
        for layer in self.encoder:
            x = layer(x, audio, batch["pad"], audio_pad)
        return self.enc_norm(x)

    def decode(self, notes: torch.Tensor, prev_col: torch.Tensor, audio, pad=None, audio_pad=None) -> torch.Tensor:
        x = notes + self.col_emb(prev_col)
        for layer in self.decoder:
            x = layer(x, audio, pad, audio_pad)
        return self.head(self.dec_norm(x))

    def forward(self, batch: dict, audio: torch.Tensor, audio_pad=None) -> torch.Tensor:
        """Teacher-forced logits (B, N, max_keys); illegal and out-of-range columns are -inf."""
        notes = self.encode_notes(batch, audio, audio_pad)
        logits = self.decode(notes, batch["prev_col"], audio, batch["pad"], audio_pad)
        return logits.masked_fill(~batch["legal"], float("-inf"))


def arranger_loss(logits: torch.Tensor, batch: dict) -> tuple[torch.Tensor, dict]:
    """CE over legal columns at non-prefix, non-padding heads. Forced heads (one legal column) are excluded."""
    n_legal = batch["legal"].sum(-1)
    use = ~batch["pad"] & ~batch["prefix"] & ~batch["context"] & (n_legal > 1)
    if not use.any():
        return logits.sum() * 0.0, {"count": 0}
    lp = F.log_softmax(logits[use].float(), dim=-1)
    target = batch["target"][use]
    nll = -lp.gather(-1, target[:, None]).squeeze(-1)
    acc = (lp.argmax(-1) == target).float()
    return nll.mean(), {"count": int(use.sum()), "nll_sum": float(nll.sum()), "correct": float(acc.sum()),
                        "uniform_nll_sum": float(torch.log(n_legal[use].float()).sum())}


# --------------------------------------------------------------------------- V32 weights

def v32_decoder_layers(model: nn.Module) -> list[nn.Module]:
    """Find VarWhisper decoder layers inside a loaded Mapperatorinator model."""
    dec = model.get_decoder() if hasattr(model, "get_decoder") else model.transformer.get_decoder()
    return list(dec.layers)


def init_from_v32(arranger: Arranger, v32_layers: list[nn.Module], encoder_from: list[int] | None = None,
                  decoder_from: list[int] | None = None) -> dict:
    """Copy V32 decoder layers (same parameter names and shapes) into the arranger's stacks.

    By default the note encoder takes V32's first layers and the column decoder its last
    layers. Returns a report of what was copied; any shape mismatch raises.
    """
    n = len(v32_layers)
    encoder_from = encoder_from if encoder_from is not None else list(range(min(n, len(arranger.encoder))))
    decoder_from = decoder_from if decoder_from is not None else list(range(n - len(arranger.decoder), n))[-len(arranger.decoder):]
    report = {"encoder": [], "decoder": []}
    for stack, src_ids, name in ((arranger.encoder, encoder_from, "encoder"), (arranger.decoder, decoder_from, "decoder")):
        for dst, i in zip(stack, src_ids):
            if i < 0:
                continue
            src = v32_layers[i].state_dict()
            own = dst.state_dict()
            copied = {}
            for k, v in src.items():
                if k in own:
                    if own[k].shape != v.shape:
                        raise ValueError(f"{name} layer from V32 {i}: {k} {tuple(v.shape)} != {tuple(own[k].shape)}")
                    copied[k] = v
            missing = sorted(set(own) - set(copied))
            if missing:
                raise ValueError(f"{name} layer from V32 {i}: no V32 weights for {missing}")
            dst.load_state_dict(copied)
            report[name].append(i)
    return report


def config_from_v32(model: nn.Module, encoder_layers: int = 4, decoder_layers: int = 4, dropout: float = 0.1) -> ArrangerConfig:
    cfg = model.transformer.config if hasattr(model, "transformer") else model.config
    return ArrangerConfig(d_model=cfg.d_model, heads=cfg.decoder_attention_heads, ffn=cfg.decoder_ffn_dim,
                          encoder_layers=encoder_layers, decoder_layers=decoder_layers, dropout=dropout,
                          activation=getattr(cfg, "activation_function", "gelu"),
                          rope_theta=float(getattr(cfg, "global_rope_theta", 10000.0)))


# --------------------------------------------------------------------------- decoding

@torch.no_grad()
def arrange_window(model: Arranger, batch: dict, audio: torch.Tensor, legal_fn, temperature: float = 0.0,
                   generator: torch.Generator | None = None) -> list[int]:
    """Choose columns note by note for one window (batch size 1).

    ``legal_fn(i)`` returns the legal columns of non-prefix note ``i`` given the choices so
    far (it must apply each choice to its own state). The decoder is re-run per note; the
    note encoder runs once. Returns the chosen columns for all non-prefix notes, in order.
    An empty legal set raises ``EmptyLegal`` (recorded by the caller, never repaired).
    """
    notes = model.encode_notes(batch, audio)
    prev = batch["prev_col"].clone()
    chosen = []
    n = notes.shape[1]
    for i in range(n):
        if batch["prefix"][0, i] or batch["context"][0, i]:
            continue
        legal = legal_fn(i)
        if not legal:
            raise EmptyLegal(i)
        logits = model.decode(notes[:, : i + 1], prev[:, : i + 1], audio)[0, i, : model.config.max_keys].float()
        mask = torch.full_like(logits, float("-inf"))
        mask[legal] = 0.0
        logits = logits + mask
        if temperature <= 0:
            col = int(logits.argmax())
        else:
            col = int(torch.multinomial(F.softmax(logits / temperature, -1), 1, generator=generator))
        chosen.append(col)
        if i + 1 < n:
            prev[0, i + 1] = col
        legal_fn.commit(i, col)
    return chosen


class EmptyLegal(RuntimeError):
    pass
