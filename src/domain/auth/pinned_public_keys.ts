// Swamp, an Automation Framework
// Copyright (C) 2026 Elder Swamp Club, Inc.
//
// This file is part of Swamp.
//
// Swamp is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation, with the Swamp
// Extension and Definition Exception (found in the "COPYING-EXCEPTION"
// file).
//
// Swamp is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with Swamp.  If not, see <https://www.gnu.org/licenses/>.

export type SigningAlgorithm = "Ed25519" | "ML-DSA-65";

export const SUPPORTED_SIGNING_ALGORITHMS: readonly SigningAlgorithm[] = [
  "Ed25519",
  "ML-DSA-65",
];

export interface PinnedPublicKey {
  /** the kid swamp-club names in the proofs this key signs */
  readonly kid: string;
  readonly alg: SigningAlgorithm;
  /** raw public key, base64url */
  readonly key: string;
}

// the only keys a proof may be signed by; pin a new key in a release before
// swamp-club signs with it
export const PINNED_PUBLIC_KEYS: readonly PinnedPublicKey[] = [
  {
    kid: "6aab0d1b1c656c22adc781d5",
    alg: "Ed25519",
    key: "rIXC70V_y64Se9pDjifRLMBWMhOmsa5z3mMCyCZXKns",
  },
  // reported beside the Ed25519 signature; never decides a run until
  // swamp-club#5398 requires it
  {
    kid: "6b132cee80b08ddf2874e2f3",
    alg: "ML-DSA-65",
    key:
      "Q9gQ4KkB1KuJRRlAjGIHqUQyLjZanUIQXA7FNerPhyv1402bYf7ZLkNxWSXVmlsrNwgg00tZPnk7PaCDoNvOZvS1tDmJH67byutdnw7TppBzVS7XUsg-3RAnJTOBcD49fX0lle9STd8S9QKixgE68riUTk7WUCILnRUDpx4_G2yJ57pFSnN-RRWMgbYt5PE-zjrm8-IlYQR-Qxd7ctgqQZE7kJlFacEjKwiGhKptf0eeiKmRp0oUeFuMHcLdz02EbqbmM__kdnsMKtxkhz4jW-v03L_XAg81zATrLleT3YghFgbG3ZUMbe8RynjOh0IjisMjtjkm7JQFYdS7zGYGRfpzSpdB1JXTeXl1TsQFewJjWtZafDlm32LnkfCVNSXI65iZhKiS1mexZrIaXwo5NpA9O-JQgXA2dqMbRA2Uy7D9bcOd_zrVrD3AZrlYfxXqaGSebn9h8IxrWkqEtUx2H6ihjq6o0bbjn_hmwBHJcFsu39icyMgweWC9XtmD_-t5Ps3ODiXzDUlwCTRNV8nkcnxHzJCtVsKrISuACTSWzGpz5gNf4SsjhNNf5eu_yUsXwaoYWD-LYS6IH6Y7RJM14mF2fsU3ovjGDVBLFWOMrs0Hv9N3R1O7JjjrC3AlPcn73KUIwk0VtHWGk8HmY_zofs1lrG5UlpkEYfGsNkOVTQ_uXu0vjG5NhjOZO38RWw2e8N-sYDtyu-oUc5KF2zIF4y5xi2EwyPmmXnW3V-6LX6cgtwwosJdyHpqueXJ9NVOVtQo7kpYKShuGYam2Tq-Gb_fwIDBV27eVG77aFRZZzmCb9GJSygvL9wf7LDv90HMIJrL9Gxr0XlENoZirddOhXdrpljWIZGzu1JgRfsu61ZJrdUK70XP35l8shzCJvH8dEXpqQHiAI4l0yT6v4m-IbkT3tUIbr2nnYllbnHYCegMWnBuCqFcFwkHMdvBbZTodKpR8uUhXdH7_4-5V1ch76nzjaPI8gP6KwMUXEbtREZXpmJr4d9oAVzdWcC7QMhMkJzEamxMExIQ2yH8kvrbVGAB9h7WZszT52LAc0HOQnRdryTNaejnhElmxCEtH3xj9Gype9hglpkZuuUjD_Ufe4D53pEzcEaK8DxgPtIbP_RdrH-JJg1GaPnKn5k2e7Tb-5LaXij0ikidl2PejuIYv6kHhLiUiFKKbBSbLbzX4WQQLnxajpGs6aoTVQ-ZrYF2Uu6yfF9Twt6NpTE7CwdOjvz0HcGfwOG6c2A9ynCXX2cetkeazi5ACsDH_4tMaN8amIGCUvd3uYcPgl52mT6lahP7TqZuybDosXPFVf-NB4vNOv37ReyjXvJuEENr1tjRsiH2KoprpnPtRhZBc6RixoR9CmxATox9swCH93UFWU6C6TnPIOCAr1BpaNssZ5J_RZO2arIPsMOGxrwJ4r4gVZ-szBKI2cizIUoGg0iPX6ZQ-EXUcrZYH_OkvZsLWdMNVN5kFqpHjjQ7OK9aARzCEE2__7LyyZr2v30QOclsWsSSioL4gPaSaeQM2FhlVQrofon27anbUljPUT1EmJHcq1BwxPdQKnps3PGW-Z0rp89tK_csEtuH9ybiRHurVcuvq_KeUgIlrzTkE1js37Mn-sIeDJXLGMTkqw3YDqwtQAE2NxD9Ex3mnNNZzPj2XPMbJ-iqu9YEhkvuqjFvUrFI-DLUijJl5K6OLpNf5RF2EyH8F7Ax1__sDjAF7-nAQYlKz1K3OPUZfDAaApei7I6o7xWzSBwb8eAJGfQPlq9rU4szl2cnyT4R1-RmsBjnkwzJSCKOTm0Pr9skTv1NdIq8pnUUCix2hT4z9P7fwdN4f60vZuMiB5Jk5flZss90uUGCzl2CjjKBdKlvqftsHdYjbM_6DGaElpTsPBteGnams7FGCkH508vPCFCBh9wuRfGKRW4XOCZMbMLCRJK68iTllFeak5XS83nZwXoXTL1ZYps_kZs6TbcGitoHo3leQaVYzHSnfW_qxQJ2Jh953W45dmpVEcbv8ckcMf_7zGpbEUMF_ySJJfo2w0PEYcQbOwOPOvRjeu4F8N0W6PNEsrbZ00a7sjROT80Or3CfhYWESGDqs1zqRstzb7zlKbTykz9wOi-dtoWpaCgaEO0didgJ2vofyrnAEzO1JW9aFABtMVIZU-Yi8wgnCzJnJZ0DN8q2hO-YwIB-tSGNv9OrtR9aHad-oRYcj7t7nJeg4y-j2_jYvmwyhZNpvdHrtUC9wa1pIKWONAkobL5uzd46nvt8V0UqGfFwCZQdf7FkyV8wAPg1ovErhjuhZLjeRAU8bU6zu1VHKTJ5j_6RF5-bD5vSH5QtCMmgZ6DHq5-czPx4FnyBhjQSpdLo36191MymcbMB9_Cys2ShmcNnbScHvtQhRAZuyoByFbharRJN-GyCTkwhNA35Rr0q1eQtsIyUWONSDB5wB-gRsi1E7brRI6xfg8W3YhwPyO1ebT_uNvAk_zzjiXU5feqffjy8NKu2blwLv1ORusRjdfbR-9Cj7D10YTOuTY2tIhsZ2tcA5FQrWIssUNLMgfkNvpmT6KQzMqVUQJXAkontl1Qxt9hk4uYWZf4qDYK7_EmgPKyS3ED_-mc8",
  },
];
