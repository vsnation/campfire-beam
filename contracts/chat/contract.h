// Beam PWA chat: an on-chain directory of @names and chat groups.
//
// What is on chain: a name, the key that owns it, the SBBS address messages to it go to, a display name;
// groups (name, creator, open or invite-only, members and their roles, bans, invites). Messages never are:
// they go wallet to wallet over SBBS, signed by the sender's key registered here.
//
// Money: registering a name locks LP tokens of BEAM's BEAM/NPH 1% pool (asset s_LpAid) in this contract.
// The wallet buys them in the same transaction (DEX trade BEAM -> NPH, then add BEAM + NPH), so every fee
// becomes liquidity of that pool. Nothing is ever unlocked: there is no withdraw, no upgrade, and the
// destructor refuses, so the liquidity stays in the pool for good.
//
// Why the contract does not hold a pot of BEAM that "anyone" turns into liquidity later: a contract cannot
// read another contract's state, so it could not check what the DEX minted; whoever pressed the button
// could keep part of it. Checking only "this many LP tokens were locked" needs no trust in anyone.
//
// Lessons from an audit of a similar contract, all handled here:
// - no shared secrets in arguments (they are public): private groups use invites signed by an admin;
// - memberships, bans, invites and roles are keyed by the user's key, never by name text, so a released
//   name passes nothing to whoever registers it next;
// - a banned user is not a member and cannot "leave" to clear the ban; counters halt on underflow;
// - one address per name (an address cannot be registered twice), lookalike names refused;
// - the creator role moves only by offer + accept, never to oneself; a group is deleted only when empty.
#pragma once

namespace PwaChat
{
    // BEAM's DEX (amm), pool BEAM (0) / NPH (47), kind 2 (1% fee): its LP token.
    static const AssetID s_LpAid = 60;

    static const uint32_t s_NameMax = 32;      // @name bytes
    static const uint32_t s_NameMin = 3;
    static const uint32_t s_DisplayMax = 64;   // display name, UTF-8 bytes
    static const uint32_t s_GroupNameMax = 48; // group name, UTF-8 bytes
    static const uint32_t s_GroupMembersMax = 500;
    static const uint32_t s_GroupsPerUserMax = 50;

    // The owner may set the registration fee within these bounds (LP token units, 8 decimals).
    static const Amount s_FeeMin = 10000;             // 0.0001 LP
    static const Amount s_FeeMax = 10000000000ULL;    // 100 LP
    // A registration may lock at most this many times the fee (protects against a wallet's mistake).
    static const uint32_t s_FeeSlack = 4;

    // SBBS max wallet channels (proto::Bbs::s_MaxWalletChannels).
    static const uint32_t s_MaxWalletChannels = 1024;

    struct Tags
    {
        static const uint8_t s_State = 0;
        static const uint8_t s_Name = 1;       // name -> Profile
        static const uint8_t s_Owner = 2;      // key -> its name
        static const uint8_t s_Addr = 3;       // SBBS address -> key (an address belongs to one name)
        static const uint8_t s_Skeleton = 4;   // lookalike form of a name -> key
        static const uint8_t s_Group = 5;      // group id -> Group
        static const uint8_t s_Member = 6;     // group id + key -> Member
        static const uint8_t s_Ban = 7;        // group id + key -> Ban
        static const uint8_t s_Invite = 8;     // group id + key -> Invite
        static const uint8_t s_Offer = 9;      // group id -> key the creator role is offered to
        static const uint8_t s_User = 10;      // key -> how many groups it is in
        // The same records again, key first, so a wallet lists its own groups and invites by prefix
        // instead of reading every membership in the contract.
        static const uint8_t s_MyGroup = 11;   // key + group id -> 1 (the role is in the member record)
        static const uint8_t s_MyInvite = 12;  // key + group id -> 1
    };

    struct Role
    {
        static const uint8_t s_Member = 0;
        static const uint8_t s_Admin = 1;
        static const uint8_t s_Creator = 2;
    };

#pragma pack (push, 1)

    // An SBBS address as the core keeps it (WalletID): 8-byte channel (big-endian) + 32-byte key.
    struct Addr
    {
        uint8_t m_p[40];
    };

    struct NameText { char m_sz[s_NameMax]; };          // zero-padded, no terminator needed at full length
    struct DisplayText { char m_sz[s_DisplayMax]; };    // zero-padded UTF-8
    struct GroupText { char m_sz[s_GroupNameMax]; };    // zero-padded UTF-8

    struct State
    {
        PubKey m_Owner;
        Amount m_FeeLp;
        PubKey m_NextOwner;   // offered the owner role (zero: no offer); it takes effect when that key accepts
    };

    struct NameKey { uint8_t m_Tag = Tags::s_Name; NameText m_Name; };
    struct Profile
    {
        PubKey m_Pk;
        Addr m_Addr;
        Height m_hRegistered;
        DisplayText m_Display;
    };

    struct OwnerKey { uint8_t m_Tag = Tags::s_Owner; PubKey m_Pk; };
    struct AddrKey { uint8_t m_Tag = Tags::s_Addr; Addr m_Addr; };
    struct SkeletonKey { uint8_t m_Tag = Tags::s_Skeleton; NameText m_Skeleton; };

    struct GroupKey { uint8_t m_Tag = Tags::s_Group; HashValue m_Gid; };
    struct Group
    {
        PubKey m_Creator;
        GroupText m_Name;
        HashValue m_Avatar;       // SHA-256 of the avatar image members exchange over SBBS, or zero
        HashValue m_About;        // SHA-256 of the description, or zero
        Height m_hCreated;
        uint32_t m_MaxMembers;
        uint32_t m_Members;
        uint8_t m_Open;           // 1: anyone with a name may join; 0: invite only
        uint8_t m_Deleted;        // a deleted group keeps this record so its id is never reused
    };

    struct MemberKey { uint8_t m_Tag = Tags::s_Member; HashValue m_Gid; PubKey m_Pk; };
    struct Member
    {
        uint8_t m_Role;
        Height m_hJoined;
    };

    struct BanKey { uint8_t m_Tag = Tags::s_Ban; HashValue m_Gid; PubKey m_Pk; };
    // m_Role: the role of whoever set the ban, at the time. Lifting it takes at least that role.
    struct Ban { PubKey m_By; Height m_h; uint8_t m_Role; };

    struct InviteKey { uint8_t m_Tag = Tags::s_Invite; HashValue m_Gid; PubKey m_Pk; };
    struct Invite { PubKey m_By; Height m_h; };

    struct OfferKey { uint8_t m_Tag = Tags::s_Offer; HashValue m_Gid; };
    struct UserKey { uint8_t m_Tag = Tags::s_User; PubKey m_Pk; };
    struct User { uint32_t m_Groups; };
    struct MyGroupKey { uint8_t m_Tag = Tags::s_MyGroup; PubKey m_Pk; HashValue m_Gid; };
    struct MyInviteKey { uint8_t m_Tag = Tags::s_MyInvite; PubKey m_Pk; HashValue m_Gid; };

    namespace Method
    {
        struct Ctor
        {
            static const uint32_t s_iMethod = 0;
            PubKey m_Owner;
            Amount m_FeeLp;
        };

        // --- owner (the fee only; the owner can never move funds or names)
        struct SetFee { static const uint32_t s_iMethod = 2; Amount m_FeeLp; };
        // offers the owner role (zero withdraws the offer); the new key takes it with AcceptOwner
        struct SetOwner { static const uint32_t s_iMethod = 3; PubKey m_Owner; };

        // --- names
        struct Register
        {
            static const uint32_t s_iMethod = 4;
            PubKey m_Pk;
            Addr m_Addr;
            NameText m_Name;
            DisplayText m_Display;
            Amount m_Lp;          // LP tokens locked here: at least the fee
        };

        struct UpdateProfile
        {
            static const uint32_t s_iMethod = 5;
            PubKey m_Pk;
            Addr m_Addr;
            DisplayText m_Display;
        };

        struct Release { static const uint32_t s_iMethod = 6; PubKey m_Pk; };

        // --- groups
        struct CreateGroup
        {
            static const uint32_t s_iMethod = 7;
            PubKey m_Pk;
            uint64_t m_Nonce;     // group id = SHA-256("pwa-chat.group", creator key, nonce)
            GroupText m_Name;
            HashValue m_Avatar;
            HashValue m_About;
            uint32_t m_MaxMembers;
            uint8_t m_Open;
        };

        struct UpdateGroup
        {
            static const uint32_t s_iMethod = 8;
            PubKey m_Pk;
            HashValue m_Gid;
            GroupText m_Name;
            HashValue m_Avatar;
            HashValue m_About;
            uint32_t m_MaxMembers;
            uint8_t m_Open;
        };

        struct Invite { static const uint32_t s_iMethod = 9; PubKey m_Pk; HashValue m_Gid; PubKey m_Target; };
        // by an admin (withdraw an invite) or by the invited key (decline)
        struct Uninvite { static const uint32_t s_iMethod = 10; PubKey m_Pk; HashValue m_Gid; PubKey m_Target; };
        struct Join { static const uint32_t s_iMethod = 11; PubKey m_Pk; HashValue m_Gid; };
        struct Leave { static const uint32_t s_iMethod = 12; PubKey m_Pk; HashValue m_Gid; };
        struct Remove { static const uint32_t s_iMethod = 13; PubKey m_Pk; HashValue m_Gid; PubKey m_Target; uint8_t m_Ban; };
        struct Unban { static const uint32_t s_iMethod = 14; PubKey m_Pk; HashValue m_Gid; PubKey m_Target; };
        struct SetRole { static const uint32_t s_iMethod = 15; PubKey m_Pk; HashValue m_Gid; PubKey m_Target; uint8_t m_Role; };
        // m_Target zero: withdraw the offer
        struct OfferCreator { static const uint32_t s_iMethod = 16; PubKey m_Pk; HashValue m_Gid; PubKey m_Target; };
        struct AcceptCreator { static const uint32_t s_iMethod = 17; PubKey m_Pk; HashValue m_Gid; };
        struct DeleteGroup { static const uint32_t s_iMethod = 18; PubKey m_Pk; HashValue m_Gid; };
        struct AcceptOwner { static const uint32_t s_iMethod = 19; };
    }

#pragma pack (pop)

    // ------------------------------------------------------------------ text rules (contract and app)

    inline bool IsNameChar(char c) { return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_'; }

    // a..z first, then a..z 0..9 _, 3..32 bytes, no "__", not ending in "_"; zero padding only after the end.
    inline bool IsValidName(const NameText& t)
    {
        uint32_t n = 0;
        while (n < s_NameMax && t.m_sz[n]) n++;
        if (n < s_NameMin) return false;
        for (uint32_t i = n; i < s_NameMax; i++) if (t.m_sz[i]) return false;
        if (t.m_sz[0] < 'a' || t.m_sz[0] > 'z') return false;
        if (t.m_sz[n - 1] == '_') return false;
        for (uint32_t i = 0; i < n; i++)
        {
            if (!IsNameChar(t.m_sz[i])) return false;
            if (i && t.m_sz[i] == '_' && t.m_sz[i - 1] == '_') return false;
        }
        return true;
    }

    // The lookalike form: 0->o, 1/i->l, 5->s, "rn"->m, "vv"->w, underscores dropped. Two names with the same
    // form cannot both exist, so @alice_1 cannot sit next to @aliceil.
    // Underscores go first, so "ar_nold" and "arnold" meet; then single letters, then pairs.
    inline void Skeleton(NameText& out, const NameText& t)
    {
        char tmp[s_NameMax];
        uint32_t n = 0;
        for (uint32_t i = 0; i < s_NameMax && t.m_sz[i]; i++)
        {
            char c = t.m_sz[i];
            if (c == '_') continue;
            if (c == '0') c = 'o';
            else if (c == '1' || c == 'i') c = 'l';
            else if (c == '5') c = 's';
            tmp[n++] = c;
        }
        for (uint32_t i = 0; i < s_NameMax; i++) out.m_sz[i] = 0;
        uint32_t o = 0;
        for (uint32_t i = 0; i < n; i++)
        {
            char c = tmp[i];
            char nx = (i + 1 < n) ? tmp[i + 1] : 0;
            if (c == 'r' && nx == 'n') { c = 'm'; i++; }
            else if (c == 'v' && nx == 'v') { c = 'w'; i++; }
            out.m_sz[o++] = c;
        }
    }

    // Spaces of any width: allowed between words, but a text of nothing else is refused.
    inline bool IsSpace(uint32_t cp)
    {
        return cp == 0x20 || cp == 0xa0 || cp == 0x1680 || (cp >= 0x2000 && cp <= 0x200a) || cp == 0x202f || cp == 0x205f || cp == 0x3000;
    }

    // Characters that show nothing (or change how the text around them reads).
    inline bool IsHidden(uint32_t cp)
    {
        if (cp >= 0x80 && cp <= 0x9f) return true;                     // C1 controls
        if (cp == 0xad || cp == 0x034f || cp == 0x061c) return true;    // soft hyphen, grapheme joiner, Arabic mark
        if (cp == 0x115f || cp == 0x1160 || cp == 0x3164 || cp == 0xffa0) return true; // Hangul fillers
        if (cp == 0x17b4 || cp == 0x17b5) return true;                  // Khmer inherent vowels
        if (cp >= 0x180b && cp <= 0x180f) return true;                  // Mongolian selectors, vowel separator
        if (cp >= 0x200b && cp <= 0x200f) return true;                  // zero-width, direction marks
        if (cp >= 0x2028 && cp <= 0x202e) return true;                  // separators, embeddings, overrides
        if (cp >= 0x2060 && cp <= 0x206f) return true;                  // joiners, isolates, invisible operators
        if (cp == 0x2800) return true;                                  // blank braille
        if (cp >= 0xfe00 && cp <= 0xfe0f) return true;                  // variation selectors
        if (cp == 0xfeff) return true;                                  // BOM
        if (cp >= 0xfff0 && cp <= 0xfffb) return true;                  // unassigned specials, interlinear annotation
        if (cp >= 0x1bca0 && cp <= 0x1bca3) return true;                // shorthand format controls
        if (cp >= 0x1d173 && cp <= 0x1d17a) return true;                // musical formatting
        if (cp >= 0xe0000 && cp <= 0xe0fff) return true;                // tags, variation selectors supplement
        return false;
    }

    // UTF-8, well formed, no control characters, no direction overrides, no invisible characters; zero
    // padding only after the end; when not empty, at least one character that is not a space.
    // bNonEmpty: at least one byte.
    template <uint32_t nMax>
    inline bool IsValidText(const char (&sz)[nMax], bool bNonEmpty)
    {
        uint32_t n = 0;
        while (n < nMax && sz[n]) n++;
        for (uint32_t i = n; i < nMax; i++) if (sz[i]) return false;
        if (bNonEmpty && !n) return false;

        bool bVisible = false;
        const uint8_t* p = (const uint8_t*) sz;
        for (uint32_t i = 0; i < n; )
        {
            uint8_t c = p[i];
            if (c < 0x80)
            {
                if (c < 0x20 || c == 0x7f) return false;
                if (c != 0x20) bVisible = true;
                i++;
                continue;
            }
            uint32_t len, cp;
            if ((c & 0xe0) == 0xc0) { len = 2; cp = c & 0x1f; }
            else if ((c & 0xf0) == 0xe0) { len = 3; cp = c & 0x0f; }
            else if ((c & 0xf8) == 0xf0) { len = 4; cp = c & 0x07; }
            else return false;
            if (i + len > n) return false;
            for (uint32_t k = 1; k < len; k++)
            {
                uint8_t cc = p[i + k];
                if ((cc & 0xc0) != 0x80) return false;
                cp = (cp << 6) | (cc & 0x3f);
            }
            // overlong, surrogates, beyond U+10FFFF
            if ((len == 2 && cp < 0x80) || (len == 3 && cp < 0x800) || (len == 4 && cp < 0x10000)) return false;
            if (cp >= 0xd800 && cp <= 0xdfff) return false;
            if (cp > 0x10ffff) return false;
            if (IsHidden(cp)) return false;
            if (!IsSpace(cp)) bVisible = true;
            i += len;
        }
        return !n || bVisible;
    }

    // The channel every BEAM wallet gives an address: the key's first 8 bytes, big-endian, mod 1024
    // (WalletID::SetChannelFromPk). So the channel follows from the key, and an address is unique exactly
    // when its key is. Key not zero (its curve validity is checked too).
    inline bool IsValidAddrShape(const Addr& a)
    {
        static_assert(s_MaxWalletChannels == 1024, "the channel is the key's bytes 6..7, low 10 bits");
        for (uint32_t i = 0; i < 6; i++) if (a.m_p[i]) return false;
        if (a.m_p[6] != (a.m_p[8 + 6] & 3) || a.m_p[7] != a.m_p[8 + 7]) return false;
        for (uint32_t i = 8; i < 40; i++) if (a.m_p[i]) return true;
        return false;
    }
}
