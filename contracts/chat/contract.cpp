// Beam PWA chat contract. See contract.h for what it keeps and why.
#include "common.h"
#include "Math.h"
#include "contract.h"

using namespace PwaChat;

namespace
{
    template <typename TKey, typename TVal>
    bool Load(const TKey& k, TVal& v) { return Env::LoadVar_T(k, v); }

    template <typename TKey>
    bool Exists(const TKey& k)
    {
        // exact-size reads only; any stored record under the key counts
        uint8_t buf[1];
        return Env::LoadVar(&k, sizeof(k), buf, 0, KeyTag::Internal) > 0;
    }

    template <typename TKey, typename TVal>
    void Save(const TKey& k, const TVal& v) { Env::SaveVar_T(k, v); }

    template <typename TKey>
    void Del(const TKey& k) { Env::DelVar_T(k); }

    void LoadState(State& s)
    {
        uint8_t k = Tags::s_State;
        Env::Halt_if(!Env::LoadVar_T(k, s));
    }

    // A signature from pk. The all-zero key is the point at infinity: "signing" with it needs no secret, so
    // it must never stand for anyone.
    void Sign(const PubKey& pk)
    {
        Env::Halt_if(_POD_(pk).IsZero());
        Env::AddSig(pk);
    }

    // A key that can sign: not zero, and a point on the curve.
    void CheckKey(const PubKey& pk)
    {
        Env::Halt_if(_POD_(pk).IsZero());
        Secp::Point p;
        Env::Halt_if(!p.Import(pk));
    }

    // An open offer of the creator role to pk ends when pk leaves the group.
    void DropOfferTo(const HashValue& gid, const PubKey& pk)
    {
        OfferKey okey;
        okey.m_Gid = gid;
        PubKey pkO;
        if (Load(okey, pkO) && (_POD_(pkO) == pk))
            Del(okey);
    }

    void CheckAddr(const Addr& a)
    {
        Env::Halt_if(!IsValidAddrShape(a));
        // the 32-byte SBBS key must be a point on the curve (BEAM's PeerID: x with an even y)
        PubKey pk;
        Env::Memcpy(&pk.m_X, a.m_p + 8, sizeof(pk.m_X));
        pk.m_Y = 0;
        Secp::Point p;
        Env::Halt_if(!p.Import(pk));
    }

    // The name a key holds, or halt.
    void RequireName(const PubKey& pk)
    {
        OwnerKey ok;
        ok.m_Pk = pk;
        Env::Halt_if(!Exists(ok));
    }

    void LoadGroup(const HashValue& gid, GroupKey& gk, Group& g)
    {
        gk.m_Gid = gid;
        Env::Halt_if(!Load(gk, g));
        Env::Halt_if(g.m_Deleted);
    }

    // The member record of pk, or halt.
    void LoadMember(const HashValue& gid, const PubKey& pk, MemberKey& mk, Member& m)
    {
        mk.m_Gid = gid;
        mk.m_Pk = pk;
        Env::Halt_if(!Load(mk, m));
    }

    void UserGroupsAdd(const PubKey& pk)
    {
        UserKey uk;
        uk.m_Pk = pk;
        User u;
        if (!Load(uk, u))
            u.m_Groups = 0;
        u.m_Groups++;
        Env::Halt_if(u.m_Groups > s_GroupsPerUserMax);
        Save(uk, u);
    }

    void UserGroupsSub(const PubKey& pk)
    {
        UserKey uk;
        uk.m_Pk = pk;
        User u;
        Env::Halt_if(!Load(uk, u));
        Env::Halt_if(!u.m_Groups);
        u.m_Groups--;
        if (u.m_Groups)
            Save(uk, u);
        else
            Del(uk);
    }

    // A member record and its key-first index, always together.
    void MemberSave(const HashValue& gid, const PubKey& pk, const Member& m)
    {
        MemberKey mk;
        mk.m_Gid = gid;
        mk.m_Pk = pk;
        Save(mk, m);
    }

    void MemberAdd(const HashValue& gid, const PubKey& pk, uint8_t nRole)
    {
        Member m;
        m.m_Role = nRole;
        m.m_hJoined = Env::get_Height();
        MemberSave(gid, pk, m);
        MyGroupKey myk;
        myk.m_Pk = pk;
        myk.m_Gid = gid;
        Save(myk, (uint8_t) 1);
        UserGroupsAdd(pk);
    }

    void MemberDel(const HashValue& gid, const PubKey& pk)
    {
        MemberKey mk;
        mk.m_Gid = gid;
        mk.m_Pk = pk;
        Del(mk);
        MyGroupKey myk;
        myk.m_Pk = pk;
        myk.m_Gid = gid;
        Del(myk);
        UserGroupsSub(pk);
    }

    // An invite and its key-first index, always together. InviteDel: false when there was none.
    bool InviteExists(const HashValue& gid, const PubKey& pk)
    {
        InviteKey ik;
        ik.m_Gid = gid;
        ik.m_Pk = pk;
        return Exists(ik);
    }

    void InviteAdd(const HashValue& gid, const PubKey& pk, const PubKey& pkBy)
    {
        InviteKey ik;
        ik.m_Gid = gid;
        ik.m_Pk = pk;
        Invite inv;
        inv.m_By = pkBy;
        inv.m_h = Env::get_Height();
        Save(ik, inv);
        MyInviteKey myk;
        myk.m_Pk = pk;
        myk.m_Gid = gid;
        Save(myk, (uint8_t) 1);
    }

    bool InviteDel(const HashValue& gid, const PubKey& pk)
    {
        if (!InviteExists(gid, pk))
            return false;
        InviteKey ik;
        ik.m_Gid = gid;
        ik.m_Pk = pk;
        Del(ik);
        MyInviteKey myk;
        myk.m_Pk = pk;
        myk.m_Gid = gid;
        Del(myk);
        return true;
    }

    void CheckGroupFields(const GroupText& name, uint32_t nMaxMembers, uint8_t bOpen)
    {
        Env::Halt_if(!IsValidText(name.m_sz, true));
        Env::Halt_if(!nMaxMembers || nMaxMembers > s_GroupMembersMax);
        Env::Halt_if(bOpen > 1);
    }
}

BEAM_EXPORT void Ctor(const Method::Ctor& r)
{
    Env::Halt_if(r.m_FeeLp < s_FeeMin || r.m_FeeLp > s_FeeMax);
    CheckKey(r.m_Owner);
    State s;
    s.m_Owner = r.m_Owner;
    s.m_FeeLp = r.m_FeeLp;
    _POD_(s.m_NextOwner).SetZero();
    uint8_t k = Tags::s_State;
    Env::SaveVar_T(k, s);
}

// The liquidity locked here stays: the contract can never be destroyed.
BEAM_EXPORT void Dtor(void*)
{
    Env::Halt();
}

BEAM_EXPORT void Method_2(const Method::SetFee& r)
{
    State s;
    LoadState(s);
    Env::Halt_if(r.m_FeeLp < s_FeeMin || r.m_FeeLp > s_FeeMax);
    s.m_FeeLp = r.m_FeeLp;
    uint8_t k = Tags::s_State;
    Env::SaveVar_T(k, s);
    Sign(s.m_Owner);
}

// Offers the owner role; nothing changes until the offered key accepts (a mistyped key loses nothing).
BEAM_EXPORT void Method_3(const Method::SetOwner& r)
{
    State s;
    LoadState(s);
    if (!_POD_(r.m_Owner).IsZero())
    {
        CheckKey(r.m_Owner); // a key someone can sign with
        Env::Halt_if(_POD_(r.m_Owner) == s.m_Owner);
    }
    s.m_NextOwner = r.m_Owner;
    uint8_t k = Tags::s_State;
    Env::SaveVar_T(k, s);
    Sign(s.m_Owner);
}

BEAM_EXPORT void Method_19(const Method::AcceptOwner& r)
{
    State s;
    LoadState(s);
    Env::Halt_if(_POD_(s.m_NextOwner).IsZero());
    s.m_Owner = s.m_NextOwner;
    _POD_(s.m_NextOwner).SetZero();
    uint8_t k = Tags::s_State;
    Env::SaveVar_T(k, s);
    Sign(s.m_Owner);
}

BEAM_EXPORT void Method_4(const Method::Register& r)
{
    State s;
    LoadState(s);

    Env::Halt_if(r.m_Lp < s.m_FeeLp);
    Env::Halt_if(r.m_Lp / s_FeeSlack > s.m_FeeLp);

    Env::Halt_if(!IsValidName(r.m_Name));
    Env::Halt_if(!IsValidText(r.m_Display.m_sz, false));
    CheckAddr(r.m_Addr);

    // one name per key
    OwnerKey ok;
    ok.m_Pk = r.m_Pk;
    Env::Halt_if(Exists(ok));

    NameKey nk;
    nk.m_Name = r.m_Name;
    Env::Halt_if(Exists(nk));

    SkeletonKey sk;
    Skeleton(sk.m_Skeleton, r.m_Name);
    Env::Halt_if(Exists(sk));

    AddrKey ak;
    ak.m_Addr = r.m_Addr;
    Env::Halt_if(Exists(ak));

    Profile p;
    p.m_Pk = r.m_Pk;
    p.m_Addr = r.m_Addr;
    p.m_hRegistered = Env::get_Height();
    p.m_Display = r.m_Display;
    Save(nk, p);
    Save(ok, r.m_Name);
    Save(sk, r.m_Pk);
    Save(ak, r.m_Pk);

    Env::FundsLock(s_LpAid, r.m_Lp);
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_5(const Method::UpdateProfile& r)
{
    OwnerKey ok;
    ok.m_Pk = r.m_Pk;
    NameKey nk;
    Env::Halt_if(!Load(ok, nk.m_Name));

    Profile p;
    Env::Halt_if(!Load(nk, p));
    Env::Halt_if(_POD_(p.m_Pk) != r.m_Pk);

    Env::Halt_if(!IsValidText(r.m_Display.m_sz, false));

    if (_POD_(p.m_Addr) != r.m_Addr)
    {
        CheckAddr(r.m_Addr);
        AddrKey akNew;
        akNew.m_Addr = r.m_Addr;
        Env::Halt_if(Exists(akNew));
        AddrKey akOld;
        akOld.m_Addr = p.m_Addr;
        Del(akOld);
        Save(akNew, r.m_Pk);
        p.m_Addr = r.m_Addr;
    }

    p.m_Display = r.m_Display;
    Save(nk, p);
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_6(const Method::Release& r)
{
    OwnerKey ok;
    ok.m_Pk = r.m_Pk;
    NameKey nk;
    Env::Halt_if(!Load(ok, nk.m_Name));

    Profile p;
    Env::Halt_if(!Load(nk, p));
    Env::Halt_if(_POD_(p.m_Pk) != r.m_Pk);

    SkeletonKey sk;
    Skeleton(sk.m_Skeleton, nk.m_Name);
    AddrKey ak;
    ak.m_Addr = p.m_Addr;

    Del(nk);
    Del(ok);
    Del(sk);
    Del(ak);
    // group memberships are keyed by the key, not the name: they stay with this key and pass to nobody
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_7(const Method::CreateGroup& r)
{
    RequireName(r.m_Pk);
    CheckGroupFields(r.m_Name, r.m_MaxMembers, r.m_Open);

    GroupKey gk;
    {
        HashProcessor::Sha256 hp;
        hp << "pwa-chat.group" << r.m_Pk << r.m_Nonce;
        hp >> gk.m_Gid;
    }
    Env::Halt_if(Exists(gk)); // also refuses the id of a deleted group

    Group g;
    g.m_Creator = r.m_Pk;
    g.m_Name = r.m_Name;
    g.m_Avatar = r.m_Avatar;
    g.m_About = r.m_About;
    g.m_hCreated = Env::get_Height();
    g.m_MaxMembers = r.m_MaxMembers;
    g.m_Members = 1;
    g.m_Open = r.m_Open;
    g.m_Deleted = 0;
    Save(gk, g);

    MemberAdd(gk.m_Gid, r.m_Pk, Role::s_Creator);
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_8(const Method::UpdateGroup& r)
{
    GroupKey gk;
    Group g;
    LoadGroup(r.m_Gid, gk, g);

    MemberKey mk;
    Member m;
    LoadMember(r.m_Gid, r.m_Pk, mk, m);
    Env::Halt_if(m.m_Role < Role::s_Admin);

    CheckGroupFields(r.m_Name, r.m_MaxMembers, r.m_Open);
    Env::Halt_if(r.m_MaxMembers < g.m_Members);

    g.m_Name = r.m_Name;
    g.m_Avatar = r.m_Avatar;
    g.m_About = r.m_About;
    g.m_MaxMembers = r.m_MaxMembers;
    g.m_Open = r.m_Open;
    Save(gk, g);
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_9(const Method::Invite& r)
{
    GroupKey gk;
    Group g;
    LoadGroup(r.m_Gid, gk, g);

    MemberKey mk;
    Member m;
    LoadMember(r.m_Gid, r.m_Pk, mk, m);
    Env::Halt_if(m.m_Role < Role::s_Admin);

    RequireName(r.m_Target);

    MemberKey mkT;
    mkT.m_Gid = r.m_Gid;
    mkT.m_Pk = r.m_Target;
    Env::Halt_if(Exists(mkT));

    BanKey bk;
    bk.m_Gid = r.m_Gid;
    bk.m_Pk = r.m_Target;
    Env::Halt_if(Exists(bk));

    Env::Halt_if(InviteExists(r.m_Gid, r.m_Target)); // already invited
    InviteAdd(r.m_Gid, r.m_Target, r.m_Pk);
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_10(const Method::Uninvite& r)
{
    Env::Halt_if(!InviteExists(r.m_Gid, r.m_Target));

    if (_POD_(r.m_Pk) != r.m_Target)
    {
        // an admin withdraws it (the group may be deleted: then any former admin record is gone, so only
        // the invited key can clear it)
        MemberKey mk;
        Member m;
        LoadMember(r.m_Gid, r.m_Pk, mk, m);
        Env::Halt_if(m.m_Role < Role::s_Admin);
    }

    InviteDel(r.m_Gid, r.m_Target);
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_11(const Method::Join& r)
{
    GroupKey gk;
    Group g;
    LoadGroup(r.m_Gid, gk, g);

    RequireName(r.m_Pk);

    MemberKey mk;
    mk.m_Gid = r.m_Gid;
    mk.m_Pk = r.m_Pk;
    Env::Halt_if(Exists(mk));

    BanKey bk;
    bk.m_Gid = r.m_Gid;
    bk.m_Pk = r.m_Pk;
    Env::Halt_if(Exists(bk));

    if (!InviteDel(r.m_Gid, r.m_Pk))
        Env::Halt_if(!g.m_Open);

    Env::Halt_if(g.m_Members >= g.m_MaxMembers);
    g.m_Members++;
    Save(gk, g);

    MemberAdd(r.m_Gid, r.m_Pk, Role::s_Member);
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_12(const Method::Leave& r)
{
    GroupKey gk;
    Group g;
    LoadGroup(r.m_Gid, gk, g);

    MemberKey mk;
    Member m;
    LoadMember(r.m_Gid, r.m_Pk, mk, m);
    Env::Halt_if(m.m_Role == Role::s_Creator); // hand the group over, or delete it when alone

    Strict::Sub(g.m_Members, 1u);
    Save(gk, g);
    MemberDel(r.m_Gid, r.m_Pk);
    DropOfferTo(r.m_Gid, r.m_Pk);
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_13(const Method::Remove& r)
{
    GroupKey gk;
    Group g;
    LoadGroup(r.m_Gid, gk, g);

    Env::Halt_if(_POD_(r.m_Pk) == r.m_Target);
    Env::Halt_if(r.m_Ban > 1);

    MemberKey mk;
    Member m;
    LoadMember(r.m_Gid, r.m_Pk, mk, m);
    Env::Halt_if(m.m_Role < Role::s_Admin);

    MemberKey mkT;
    mkT.m_Gid = r.m_Gid;
    mkT.m_Pk = r.m_Target;
    Member mT;
    bool bMember = Load(mkT, mT);
    if (bMember)
    {
        Env::Halt_if(mT.m_Role >= m.m_Role); // admins remove members; the creator removes anyone
        Strict::Sub(g.m_Members, 1u);
        Save(gk, g);
        MemberDel(r.m_Gid, r.m_Target);
        DropOfferTo(r.m_Gid, r.m_Target);
    }
    else
        Env::Halt_if(!r.m_Ban); // nothing to do

    if (r.m_Ban)
    {
        BanKey bk;
        bk.m_Gid = r.m_Gid;
        bk.m_Pk = r.m_Target;
        Env::Halt_if(Exists(bk)); // already banned: an existing ban is never rewritten (or lowered)
        Ban b;
        b.m_By = r.m_Pk;
        b.m_h = Env::get_Height();
        b.m_Role = m.m_Role;
        Save(bk, b);

        InviteDel(r.m_Gid, r.m_Target);
    }

    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_14(const Method::Unban& r)
{
    GroupKey gk;
    Group g;
    LoadGroup(r.m_Gid, gk, g);

    MemberKey mk;
    Member m;
    LoadMember(r.m_Gid, r.m_Pk, mk, m);
    Env::Halt_if(m.m_Role < Role::s_Admin);

    BanKey bk;
    bk.m_Gid = r.m_Gid;
    bk.m_Pk = r.m_Target;
    Ban b;
    Env::Halt_if(!Load(bk, b));
    Env::Halt_if(m.m_Role < b.m_Role); // a ban the creator set is lifted only by the creator
    Del(bk);
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_15(const Method::SetRole& r)
{
    GroupKey gk;
    Group g;
    LoadGroup(r.m_Gid, gk, g);

    Env::Halt_if(_POD_(r.m_Pk) == r.m_Target);
    Env::Halt_if(r.m_Role > Role::s_Admin); // the creator role moves only by offer + accept

    MemberKey mk;
    Member m;
    LoadMember(r.m_Gid, r.m_Pk, mk, m);
    Env::Halt_if(m.m_Role != Role::s_Creator);

    MemberKey mkT;
    Member mT;
    LoadMember(r.m_Gid, r.m_Target, mkT, mT);
    Env::Halt_if(mT.m_Role == r.m_Role);
    mT.m_Role = r.m_Role;
    MemberSave(r.m_Gid, r.m_Target, mT);
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_16(const Method::OfferCreator& r)
{
    GroupKey gk;
    Group g;
    LoadGroup(r.m_Gid, gk, g);

    MemberKey mk;
    Member m;
    LoadMember(r.m_Gid, r.m_Pk, mk, m);
    Env::Halt_if(m.m_Role != Role::s_Creator);

    OfferKey okey;
    okey.m_Gid = r.m_Gid;
    if (_POD_(r.m_Target).IsZero())
        Del(okey);
    else
    {
        Env::Halt_if(_POD_(r.m_Pk) == r.m_Target);
        MemberKey mkT;
        Member mT;
        LoadMember(r.m_Gid, r.m_Target, mkT, mT);
        Save(okey, r.m_Target);
    }
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_17(const Method::AcceptCreator& r)
{
    GroupKey gk;
    Group g;
    LoadGroup(r.m_Gid, gk, g);

    OfferKey okey;
    okey.m_Gid = r.m_Gid;
    PubKey pkOffered;
    Env::Halt_if(!Load(okey, pkOffered));
    Env::Halt_if(_POD_(pkOffered) != r.m_Pk);

    MemberKey mkNew;
    Member mNew;
    LoadMember(r.m_Gid, r.m_Pk, mkNew, mNew); // still a member

    MemberKey mkOld;
    Member mOld;
    LoadMember(r.m_Gid, g.m_Creator, mkOld, mOld);
    Env::Halt_if(mOld.m_Role != Role::s_Creator);

    mOld.m_Role = Role::s_Admin;
    Save(mkOld, mOld);
    mNew.m_Role = Role::s_Creator;
    Save(mkNew, mNew);

    g.m_Creator = r.m_Pk;
    Save(gk, g);
    Del(okey);
    Sign(r.m_Pk);
}

BEAM_EXPORT void Method_18(const Method::DeleteGroup& r)
{
    GroupKey gk;
    Group g;
    LoadGroup(r.m_Gid, gk, g);

    MemberKey mk;
    Member m;
    LoadMember(r.m_Gid, r.m_Pk, mk, m);
    Env::Halt_if(m.m_Role != Role::s_Creator);
    Env::Halt_if(g.m_Members != 1); // remove the others first: no member record is left behind

    MemberDel(r.m_Gid, r.m_Pk);
    OfferKey okey;
    okey.m_Gid = r.m_Gid;
    Del(okey);

    // keep a tombstone so this id (creator key + nonce) is never reused with stale bans or invites
    g.m_Members = 0;
    g.m_Deleted = 1;
    Save(gk, g);
    Sign(r.m_Pk);
}
